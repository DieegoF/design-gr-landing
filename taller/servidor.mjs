// Servidor del cuaderno del taller: usuarios con clave, los trabajos en SQLite y una copia por día.
// Sin framework a propósito: son dos páginas y pocas rutas, y así usa poca memoria en Railway.
// Vive en /admin porque la landing (Vercel) deriva ahí: designgr.diegodev.com.ar/admin
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const AQUI = path.dirname(fileURLToPath(import.meta.url));
const { CODIGO_INICIAL = "", RAILWAY_ENVIRONMENT, RAILWAY_VOLUME_MOUNT_PATH } = process.env;
const BASE = "/admin";
const PUERTO = Number(process.env.PORT || 3000);
const DATOS = process.env.DATOS_DIR || RAILWAY_VOLUME_MOUNT_PATH || path.join(AQUI, "datos");
const DIA = 86_400_000;
const DURA_SESION = 30 * DIA;
const COPIAS = 14;

const cortar = (m) => {
  console.error(`No se puede iniciar: ${m}`);
  process.exit(1);
};
// Sin volumen, Railway borra los archivos en cada deploy: mejor no arrancar que perder los trabajos.
if (RAILWAY_ENVIRONMENT && !RAILWAY_VOLUME_MOUNT_PATH)
  cortar("falta el volumen para guardar los trabajos.");

// ---------- base ----------
const DIR_COPIAS = path.join(DATOS, "copias");
fs.mkdirSync(DIR_COPIAS, { recursive: true });
const db = new DatabaseSync(path.join(DATOS, "taller.db"));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS trabajos (
    id TEXT PRIMARY KEY,
    nom TEXT NOT NULL,
    mod INTEGER NOT NULL,
    v TEXT NOT NULL,
    borrado INTEGER
  );
  CREATE TABLE IF NOT EXISTS usuarios (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    usuario TEXT NOT NULL UNIQUE COLLATE NOCASE,
    clave TEXT NOT NULL,
    admin INTEGER NOT NULL DEFAULT 0,
    creado INTEGER NOT NULL
  );
`);
const q = {
  todos: db.prepare("SELECT id, nom, mod, v FROM trabajos WHERE borrado IS NULL ORDER BY mod DESC"),
  uno: db.prepare("SELECT mod, borrado FROM trabajos WHERE id = ?"),
  guardar: db.prepare(`INSERT INTO trabajos (id, nom, mod, v) VALUES (?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET nom = excluded.nom, mod = excluded.mod, v = excluded.v, borrado = NULL`),
  borrar: db.prepare("UPDATE trabajos SET borrado = ? WHERE id = ? AND borrado IS NULL"),
  purgar: db.prepare("DELETE FROM trabajos WHERE borrado < ?"),
};
const u = {
  hay: db.prepare("SELECT COUNT(*) AS n FROM usuarios"),
  todos: db.prepare("SELECT id, usuario, admin, creado FROM usuarios ORDER BY usuario"),
  porNombre: db.prepare("SELECT * FROM usuarios WHERE usuario = ?"),
  porId: db.prepare("SELECT * FROM usuarios WHERE id = ?"),
  crear: db.prepare("INSERT INTO usuarios (usuario, clave, admin, creado) VALUES (?, ?, ?, ?)"),
  crearPrimero: db.prepare(`INSERT INTO usuarios (usuario, clave, admin, creado)
    SELECT ?, ?, 1, ? WHERE NOT EXISTS (SELECT 1 FROM usuarios)`),
  clave: db.prepare("UPDATE usuarios SET clave = ? WHERE id = ?"),
  cuenta: db.prepare("UPDATE usuarios SET usuario = ?, clave = ? WHERE id = ?"),
  borrar: db.prepare("DELETE FROM usuarios WHERE id = ?"),
};
const sinUsuarios = () => u.hay.get().n === 0;
if (sinUsuarios() && CODIGO_INICIAL.length < 24)
  cortar("no hay usuarios y CODIGO_INICIAL tiene que tener al menos 24 caracteres.");

// Firma de las sesiones: se crea sola la primera vez y queda en el volumen, fuera de la base y de sus copias.
const ARCHIVO_SECRETO = path.join(DATOS, "secreto");
if (!fs.existsSync(ARCHIVO_SECRETO))
  fs.writeFileSync(ARCHIVO_SECRETO, randomBytes(32).toString("hex"), { mode: 0o600 });
const SECRETO = fs.readFileSync(ARCHIVO_SECRETO, "utf8");

let rev = randomBytes(6).toString("hex");
const cambio = () => (rev = randomBytes(6).toString("hex"));

function copiaDiaria() {
  try {
    q.purgar.run(Date.now() - 30 * DIA);
    const archivo = path.join(DIR_COPIAS, `${new Date().toISOString().slice(0, 10)}.db`);
    if (!fs.existsSync(archivo)) {
      db.exec(`VACUUM INTO '${archivo.replaceAll("'", "''")}'`);
      const viejas = fs
        .readdirSync(DIR_COPIAS)
        .filter((f) => /^\d{4}-\d\d-\d\d\.db$/.test(f))
        .sort()
        .slice(0, -COPIAS);
      for (const f of viejas) fs.unlinkSync(path.join(DIR_COPIAS, f));
    }
  } catch (e) {
    console.error("No se pudo hacer la copia diaria:", e.message);
  }
}
copiaDiaria();
setInterval(copiaDiaria, 6 * 3_600_000).unref();

/** Valida un trabajo que llega de afuera. Devuelve null si no sirve. */
function validar(id, t) {
  if (!/^[\w-]{1,60}$/.test(id) || !t || typeof t.v !== "string" || !Number.isSafeInteger(t.mod))
    return null;
  if (t.mod < 1 || t.mod > Date.now() + DIA) return null;
  try {
    if (!Array.isArray(JSON.parse(t.v).mods)) return null;
  } catch {
    return null;
  }
  return { nom: String(t.nom ?? "").slice(0, 200), mod: t.mod, v: t.v };
}

/** Guarda si es más nuevo que lo que hay. Devuelve el código HTTP. */
function guardar(id, t) {
  const hay = q.uno.get(id);
  if (hay?.borrado && t.mod <= hay.borrado) return 410;
  if (hay && !hay.borrado && t.mod < hay.mod) return 409;
  q.guardar.run(id, t.nom, t.mod, t.v);
  return 204;
}

// ---------- usuarios y sesión ----------
const derivar = promisify(scrypt);
const resumen = (t) => createHash("sha256").update(t).digest();
const iguales = (a, b) => timingSafeEqual(resumen(a), resumen(b));

async function cifrar(clave) {
  const sal = randomBytes(16).toString("hex");
  return `${sal}:${(await derivar(clave, sal, 64)).toString("hex")}`;
}
async function claveCorrecta(clave, guardada) {
  const [sal, hash] = guardada.split(":");
  return timingSafeEqual(await derivar(clave, sal, 64), Buffer.from(hash, "hex"));
}
// Si el usuario no existe se compara igual contra esta, para no delatarlo por el tiempo de respuesta.
const CLAVE_FALSA = await cifrar(randomBytes(16).toString("hex"));

function nombreValido(nombre) {
  const usuario = String(nombre ?? "").trim();
  if (!/^[\p{L}\p{N}._@-]{3,60}$/u.test(usuario))
    throw new ErrorHttp(400, "El usuario tiene que tener 3 letras o más, sin espacios.");
  return usuario;
}
const datosUsuario = (d) => ({ usuario: nombreValido(d?.usuario), clave: claveNueva(d?.clave) });
function claveNueva(clave) {
  if (typeof clave !== "string" || clave.length < 10 || clave.length > 200)
    throw new ErrorHttp(400, "La clave tiene que tener al menos 10 caracteres.");
  return clave;
}

// La clave cifrada entra en la firma: al cambiarla o borrar el usuario se cierran sus sesiones.
const firmar = (quien, vence) =>
  createHmac("sha256", SECRETO).update(`${quien.id}.${vence}.${quien.clave}`).digest("hex");

function sesion(req) {
  const [, id, vence, firma] =
    /(?:^|;\s*)taller=(\d{1,9})\.(\d{1,15})\.([0-9a-f]{64})(?:;|$)/.exec(
      req.headers.cookie || "",
    ) || [];
  if (!id || Number(vence) < Date.now()) return null;
  const quien = u.porId.get(Number(id));
  return quien && iguales(firma, firmar(quien, vence)) ? quien : null;
}
function abrirSesion(req, quien) {
  const vence = Date.now() + DURA_SESION;
  return {
    "set-cookie": cookie(req, `${quien.id}.${vence}.${firmar(quien, vence)}`, DURA_SESION / 1000),
  };
}
function cookie(req, valor, segundos) {
  const segura = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  return `taller=${valor}; Path=${BASE}; HttpOnly; SameSite=Lax; Max-Age=${segundos}${segura}`;
}

// Freno a quien prueba claves: 8 errores por equipo y 60 en total cada 15 minutos.
const VENTANA = 15 * 60_000;
let fallos = [];
const ipDe = (req) =>
  String(
    // Por la landing, x-real-ip es la de Vercel; la del visitante viene acá.
    req.headers["x-vercel-forwarded-for"] ||
      req.headers["x-real-ip"] ||
      req.headers["x-forwarded-for"]?.split(",").pop() ||
      req.socket.remoteAddress,
  ).trim();
function frenado(ip) {
  fallos = fallos.filter((f) => f.t > Date.now() - VENTANA);
  return fallos.length >= 60 || fallos.filter((f) => f.ip === ip).length >= 8;
}

// ---------- http ----------
const HTML = "text/html; charset=utf-8";
const JS = "text/javascript; charset=utf-8";
const PUBLICO = path.join(AQUI, "publico");
const MODULOS = path.join(AQUI, "node_modules");
const ARCHIVOS = {
  "/usuarios": [path.join(PUBLICO, "usuarios.html"), HTML],
  "/": [path.join(PUBLICO, "index.html"), HTML],
  "/puente.js": [path.join(PUBLICO, "puente.js"), JS],
  "/vendor/jspdf.js": [path.join(MODULOS, "jspdf/dist/jspdf.umd.min.js"), JS],
  "/vendor/autotable.js": [
    path.join(MODULOS, "jspdf-autotable/dist/jspdf.plugin.autotable.min.js"),
    JS,
  ],
};
const SEGURIDAD = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
  "strict-transport-security": "max-age=31536000",
  "content-security-policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

class ErrorHttp extends Error {
  constructor(codigo, mensaje) {
    super(mensaje);
    this.codigo = codigo;
  }
}

async function leerJson(req, maximo) {
  const partes = [];
  let total = 0;
  for await (const p of req) {
    total += p.length;
    if (total > maximo) throw new ErrorHttp(413, "El archivo es demasiado grande.");
    partes.push(p);
  }
  try {
    return JSON.parse(Buffer.concat(partes).toString("utf8"));
  } catch {
    throw new ErrorHttp(400, "El archivo no tiene el formato esperado.");
  }
}

async function atender(req, res) {
  const url = new URL(req.url, "http://x");
  const ruta = url.pathname.slice(BASE.length) || "/";
  const responder = (codigo, cuerpo, extra = {}) => {
    const json = cuerpo !== undefined && typeof cuerpo !== "string" && !Buffer.isBuffer(cuerpo);
    res.writeHead(codigo, {
      ...SEGURIDAD,
      "cache-control": "no-store",
      ...(json ? { "content-type": "application/json; charset=utf-8" } : {}),
      ...extra,
    });
    res.end(json ? JSON.stringify(cuerpo) : cuerpo);
  };
  const lee = req.method === "GET" || req.method === "HEAD";

  const ir = (destino) => responder(302, "", { location: BASE + destino });

  if (url.pathname === "/salud" && lee)
    return responder(200, "ok", { "content-type": "text/plain" });
  if (url.pathname === "/" && lee) return ir("");
  if (url.pathname !== BASE && !url.pathname.startsWith(`${BASE}/`))
    throw new ErrorHttp(404, "No existe.");

  const quien = sesion(req);
  const pagina = (nombre) =>
    responder(200, fs.readFileSync(path.join(PUBLICO, nombre)), { "content-type": HTML });
  if (ruta === "/entrar" && lee) return quien ? ir("") : pagina("entrar.html");
  if (ruta === "/primera-vez" && lee) return sinUsuarios() ? pagina("entrar.html") : ir("/entrar");

  // Un formulario de otra página no puede mandar este encabezado.
  if (!lee && req.headers["x-taller"] !== "1") throw new ErrorHttp(403, "Pedido no permitido.");

  if ((ruta === "/api/entrar" || ruta === "/api/primera-vez") && req.method === "POST") {
    const ip = ipDe(req);
    if (frenado(ip))
      throw new ErrorHttp(429, "Demasiados intentos. Esperá 15 minutos y probá de nuevo.");
    const d = await leerJson(req, 2000);
    const fallar = (mensaje) => {
      fallos.push({ ip, t: Date.now() });
      throw new ErrorHttp(401, mensaje);
    };
    let entra;
    if (ruta === "/api/primera-vez") {
      if (!sinUsuarios()) throw new ErrorHttp(410, "Ya hay un usuario creado. Entrá con tu clave.");
      if (typeof d?.codigo !== "string" || !iguales(d.codigo, CODIGO_INICIAL))
        fallar("El link de activación no es correcto. Copialo completo.");
      const { usuario, clave } = datosUsuario(d);
      if (!u.crearPrimero.run(usuario, await cifrar(clave), Date.now()).changes)
        throw new ErrorHttp(410, "Ya hay un usuario creado. Entrá con tu clave.");
      entra = u.porNombre.get(usuario);
    } else {
      const existe = u.porNombre.get(String(d?.usuario ?? "").trim());
      const bien = await claveCorrecta(
        String(d?.clave ?? "").slice(0, 200),
        existe?.clave ?? CLAVE_FALSA,
      );
      if (!existe || !bien) fallar("El usuario o la clave no son correctos.");
      entra = existe;
    }
    fallos = fallos.filter((f) => f.ip !== ip);
    return responder(204, undefined, abrirSesion(req, entra));
  }

  if (!quien) {
    if (ruta.startsWith("/api/") || !lee) throw new ErrorHttp(401, "Entrá con tu usuario y clave.");
    return ir(sinUsuarios() ? "/primera-vez" : "/entrar");
  }

  if (ruta === "/api/salir" && req.method === "POST")
    return responder(204, undefined, { "set-cookie": cookie(req, "", 0) });

  if (ruta === "/api/yo" && lee)
    return responder(200, { usuario: quien.usuario, admin: Boolean(quien.admin) });
  // Cada uno cambia su usuario, su clave o los dos, confirmando con la clave actual.
  if (ruta === "/api/yo" && req.method === "PUT") {
    if (frenado(`u${quien.id}`))
      throw new ErrorHttp(429, "Demasiados intentos. Esperá 15 minutos.");
    const d = await leerJson(req, 2000);
    const usuario = nombreValido(d?.usuario);
    const clave = d.clave ? claveNueva(d.clave) : null;
    if (!(await claveCorrecta(String(d.actual ?? "").slice(0, 200), quien.clave))) {
      fallos.push({ ip: `u${quien.id}`, t: Date.now() });
      throw new ErrorHttp(400, "La clave actual no es correcta.");
    }
    const hash = clave ? await cifrar(clave) : quien.clave;
    const mismo = u.porNombre.get(usuario);
    if (mismo && mismo.id !== quien.id)
      throw new ErrorHttp(409, "Ya existe un usuario con ese nombre.");
    u.cuenta.run(usuario, hash, quien.id);
    return responder(204, undefined, abrirSesion(req, u.porId.get(quien.id)));
  }

  if (ruta.startsWith("/api/usuarios")) {
    if (!quien.admin) throw new ErrorHttp(403, "Solo el administrador maneja los usuarios.");
    if (ruta === "/api/usuarios" && lee)
      return responder(
        200,
        u.todos.all().map((x) => ({ ...x, admin: Boolean(x.admin), yo: x.id === quien.id })),
      );
    if (ruta === "/api/usuarios" && req.method === "POST") {
      const { usuario, clave } = datosUsuario(await leerJson(req, 2000));
      const hash = await cifrar(clave);
      if (u.porNombre.get(usuario))
        throw new ErrorHttp(409, "Ya existe un usuario con ese nombre.");
      u.crear.run(usuario, hash, 0, Date.now());
      return responder(204);
    }
    const [, uid, sub] = /^\/api\/usuarios\/(\d{1,9})(\/clave)?$/.exec(ruta) || [];
    const otro = uid && u.porId.get(Number(uid));
    if (otro && otro.id === quien.id)
      throw new ErrorHttp(400, "Tus datos se cambian en «Mi usuario y clave».");
    if (otro && sub && req.method === "PUT") {
      const { clave } = (await leerJson(req, 2000)) ?? {};
      u.clave.run(await cifrar(claveNueva(clave)), otro.id);
      return responder(204);
    }
    if (otro && !sub && req.method === "DELETE") {
      u.borrar.run(otro.id);
      return responder(204);
    }
    throw new ErrorHttp(404, "No existe ese usuario.");
  }

  if (ruta === "/api/trabajos" && lee) {
    if (url.searchParams.get("rev") === rev) return responder(304);
    return responder(200, { rev, trabajos: q.todos.all() });
  }

  const id = /^\/api\/trabajos\/([\w-]{1,60})$/.exec(ruta)?.[1];
  if (id && req.method === "PUT") {
    const t = validar(id, await leerJson(req, 2_000_000));
    if (!t) throw new ErrorHttp(400, "El trabajo no tiene el formato esperado.");
    const codigo = guardar(id, t);
    if (codigo === 204) cambio();
    return responder(codigo);
  }
  if (id && req.method === "DELETE") {
    q.borrar.run(Date.now(), id);
    cambio();
    return responder(204);
  }

  if (ruta === "/api/copia" && lee) {
    const fecha = new Date().toISOString().slice(0, 10);
    return responder(
      200,
      { fecha, trabajos: q.todos.all() },
      { "content-disposition": `attachment; filename="cuaderno-taller-${fecha}.json"` },
    );
  }
  if (ruta === "/api/copia" && req.method === "POST") {
    const d = await leerJson(req, 20_000_000);
    if (!Array.isArray(d?.trabajos))
      throw new ErrorHttp(400, "Ese archivo no es una copia del cuaderno.");
    const lista = d.trabajos.map((t) => ({ id: String(t?.id), t: validar(String(t?.id), t) }));
    if (lista.some((x) => !x.t))
      throw new ErrorHttp(400, "La copia tiene un trabajo dañado. No se cargó nada.");
    let nuevos = 0;
    db.exec("BEGIN");
    try {
      for (const { id: i, t } of lista) {
        const hay = q.uno.get(i);
        // Cargar una copia también recupera lo borrado; nunca pisa algo más nuevo.
        if (hay && !hay.borrado && t.mod <= hay.mod) continue;
        q.guardar.run(i, t.nom, hay?.borrado ? Date.now() : t.mod, t.v);
        nuevos++;
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    if (nuevos) cambio();
    return responder(200, { nuevos });
  }

  const archivo = lee && Object.hasOwn(ARCHIVOS, ruta) ? ARCHIVOS[ruta] : null;
  if (archivo) return responder(200, fs.readFileSync(archivo[0]), { "content-type": archivo[1] });
  throw new ErrorHttp(404, "No existe.");
}

const servidor = http.createServer((req, res) => {
  atender(req, res).catch((e) => {
    if (!(e instanceof ErrorHttp)) console.error(req.method, req.url.split("?")[0], e);
    if (res.headersSent) return res.destroy();
    res.writeHead(e.codigo || 500, {
      ...SEGURIDAD,
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
      ...(e.codigo === 413 ? { connection: "close" } : {}),
    });
    res.end(
      JSON.stringify({
        error: e instanceof ErrorHttp ? e.message : "Hubo un error en el servidor.",
      }),
    );
  });
});
servidor.listen(PUERTO, () =>
  console.log(`Cuaderno del taller en el puerto ${servidor.address().port}`),
);

for (const s of ["SIGTERM", "SIGINT"])
  process.on(s, () => {
    servidor.close(() => {
      db.close();
      process.exit(0);
    });
    servidor.closeIdleConnections();
    setTimeout(() => process.exit(0), 5000).unref();
  });
