// Servidor del cuaderno del taller: una clave compartida, los trabajos en SQLite y una copia por día.
// Sin framework a propósito: es una página y cinco rutas, y así usa poca memoria en Railway.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const AQUI = path.dirname(fileURLToPath(import.meta.url));
const {
  TALLER_CLAVE = "",
  SESION_SECRETO = "",
  RAILWAY_ENVIRONMENT,
  RAILWAY_VOLUME_MOUNT_PATH,
} = process.env;
const PUERTO = Number(process.env.PORT || 3000);
const DATOS = process.env.DATOS_DIR || RAILWAY_VOLUME_MOUNT_PATH || path.join(AQUI, "datos");
const DIA = 86_400_000;
const DURA_SESION = 30 * DIA;
const COPIAS = 14;

const cortar = (m) => {
  console.error(`No se puede iniciar: ${m}`);
  process.exit(1);
};
if (TALLER_CLAVE.length < 10) cortar("TALLER_CLAVE tiene que tener al menos 10 caracteres.");
if (SESION_SECRETO.length < 32) cortar("SESION_SECRETO tiene que tener al menos 32 caracteres.");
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
`);
const q = {
  todos: db.prepare("SELECT id, nom, mod, v FROM trabajos WHERE borrado IS NULL ORDER BY mod DESC"),
  uno: db.prepare("SELECT mod, borrado FROM trabajos WHERE id = ?"),
  guardar: db.prepare(`INSERT INTO trabajos (id, nom, mod, v) VALUES (?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET nom = excluded.nom, mod = excluded.mod, v = excluded.v, borrado = NULL`),
  borrar: db.prepare("UPDATE trabajos SET borrado = ? WHERE id = ? AND borrado IS NULL"),
  purgar: db.prepare("DELETE FROM trabajos WHERE borrado < ?"),
};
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

// ---------- sesión ----------
const resumen = (t) => createHash("sha256").update(t).digest();
const iguales = (a, b) => timingSafeEqual(resumen(a), resumen(b));
// La clave entra en la firma: al cambiarla se cierran todas las sesiones.
const firmar = (vence) =>
  createHmac("sha256", SESION_SECRETO)
    .update(`${vence}.`)
    .update(resumen(TALLER_CLAVE))
    .digest("hex");

function conSesion(req) {
  const [, vence, firma] =
    /(?:^|;\s*)taller=(\d+)\.([0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie || "") || [];
  return Boolean(vence) && Number(vence) > Date.now() && iguales(firma, firmar(vence));
}
function cookie(req, valor, segundos) {
  const segura = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  return `taller=${valor}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${segundos}${segura}`;
}

// Freno a quien prueba claves: 8 errores por equipo y 60 en total cada 15 minutos.
const VENTANA = 15 * 60_000;
let fallos = [];
const ipDe = (req) =>
  String(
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
  const ruta = url.pathname;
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

  if (ruta === "/salud" && lee) return responder(200, "ok", { "content-type": "text/plain" });
  if (ruta === "/entrar" && lee) {
    if (conSesion(req)) return responder(302, "", { location: "/" });
    return responder(200, fs.readFileSync(path.join(PUBLICO, "entrar.html")), {
      "content-type": HTML,
    });
  }
  // Un formulario de otra página no puede mandar este encabezado.
  if (!lee && req.headers["x-taller"] !== "1") throw new ErrorHttp(403, "Pedido no permitido.");

  if (ruta === "/api/entrar" && req.method === "POST") {
    const ip = ipDe(req);
    if (frenado(ip))
      throw new ErrorHttp(429, "Demasiados intentos. Esperá 15 minutos y probá de nuevo.");
    const { clave } = (await leerJson(req, 2000)) ?? {};
    if (typeof clave !== "string" || !iguales(clave, TALLER_CLAVE)) {
      fallos.push({ ip, t: Date.now() });
      throw new ErrorHttp(401, "La clave no es correcta.");
    }
    fallos = fallos.filter((f) => f.ip !== ip);
    const vence = Date.now() + DURA_SESION;
    return responder(204, undefined, {
      "set-cookie": cookie(req, `${vence}.${firmar(vence)}`, DURA_SESION / 1000),
    });
  }

  if (!conSesion(req)) {
    if (ruta.startsWith("/api/") || !lee)
      throw new ErrorHttp(401, "Entrá con la clave del taller.");
    return responder(302, "", { location: "/entrar" });
  }

  if (ruta === "/api/salir" && req.method === "POST")
    return responder(204, undefined, { "set-cookie": cookie(req, "", 0) });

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
