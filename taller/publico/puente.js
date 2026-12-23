// Puente entre el cuaderno y el servidor: trae los trabajos, guarda los cambios y descarga archivos.
// El cuaderno guarda siempre una copia en el navegador; si no hay internet, sube los cambios cuando vuelve.
window.puente = (() => {
  const CADA_MS = 8000;
  let rev = "";
  let docs = null;
  let avisar = null;
  let huboFallo = false;

  async function pedir(ruta, opciones = {}) {
    const r = await fetch(ruta, {
      ...opciones,
      headers: { "x-taller": "1", "content-type": "application/json" },
    });
    if (r.status === 401) {
      location.href = "/admin/entrar";
      throw new Error("La sesión venció.");
    }
    return r;
  }

  async function traer() {
    if (!avisar) return;
    try {
      const r = await pedir(`/admin/api/trabajos?rev=${encodeURIComponent(rev)}`);
      if (r.status !== 304) {
        if (!r.ok) throw new Error(`Error ${r.status}`);
        const d = await r.json();
        rev = d.rev;
        docs = d.trabajos.map((t) => ({ id: t.id, data: () => t }));
      } else if (!huboFallo) return;
      huboFallo = false;
      avisar.bien({ metadata: { fromCache: false }, docs });
    } catch (e) {
      huboFallo = true;
      avisar.mal(e);
    }
  }

  const trabajos = {
    onSnapshot(bien, mal) {
      avisar = { bien, mal };
      traer();
      setInterval(() => document.visibilityState === "visible" && traer(), CADA_MS);
      document.addEventListener(
        "visibilitychange",
        () => document.visibilityState === "visible" && traer(),
      );
      addEventListener("online", traer);
    },
    doc: (id) => ({
      async set(t) {
        try {
          const r = await pedir(`/admin/api/trabajos/${id}`, {
            method: "PUT",
            body: JSON.stringify(t),
          });
          // 409 y 410: en otro equipo hay una versión más nueva o lo borraron. Se trae lo del servidor.
          if (!r.ok && r.status !== 409 && r.status !== 410) throw new Error(`Error ${r.status}`);
          if (r.status === 409 || r.status === 410) rev = "";
        } catch (e) {
          huboFallo = true;
          throw e;
        }
        setTimeout(traer, 0);
      },
      async delete() {
        const r = await pedir(`/admin/api/trabajos/${id}`, { method: "DELETE" });
        if (!r.ok) throw new Error(`Error ${r.status}`);
      },
    }),
  };

  return {
    trabajos,
    bajar(nombre, blob) {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = nombre;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    },
    async cargarCopia(texto) {
      const r = await pedir("/admin/api/copia", { method: "POST", body: texto });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || "No se pudo cargar la copia.");
      await traer();
      return `Copia cargada: ${d.nuevos} trabajos agregados o actualizados.`;
    },
    async salir() {
      const r = await pedir("/admin/api/salir", { method: "POST" });
      if (!r.ok) throw new Error(`Error ${r.status}`);
    },
  };
})();
