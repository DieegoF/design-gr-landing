import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLAVE = "clave-de-prueba";
const CODIGO = "c".repeat(32);
const SERVIDOR = path.resolve(__dirname, "../taller/servidor.mjs");
const datos = fs.mkdtempSync(path.join(os.tmpdir(), "taller-"));
let proceso: ChildProcess;
let base = "";
let cookie = "";

function iniciar(env: Record<string, string>) {
  return spawn(process.execPath, [SERVIDOR], {
    env: { PATH: process.env.PATH ?? "", PORT: "0", DATOS_DIR: datos, ...env },
  });
}
async function levantar() {
  proceso = iniciar({ CODIGO_INICIAL: CODIGO });
  const puerto = await new Promise<string>((ok, mal) => {
    proceso.stdout!.on("data", (d) => {
      const m = /puerto (\d+)/.exec(String(d));
      if (m) ok(m[1]);
    });
    proceso.on("exit", () => mal(new Error("el servidor no arrancó")));
  });
  base = `http://127.0.0.1:${puerto}`;
}
async function apagar() {
  const fin = new Promise((r) => proceso.on("exit", r));
  proceso.kill("SIGTERM");
  await fin;
}
const pedir = (ruta: string, o: RequestInit & { ip?: string } = {}) =>
  fetch(base + (ruta === "/salud" ? ruta : `/admin${ruta}`), {
    redirect: "manual",
    ...o,
    headers: { "x-taller": "1", cookie, "x-real-ip": o.ip ?? "1.1.1.1", ...o.headers },
  });
const entrar = (usuario: string, clave: string, ip?: string) =>
  pedir("/api/entrar", { method: "POST", body: JSON.stringify({ usuario, clave }), ip });
const mandar = (ruta: string, method: string, datos: unknown, sesion = cookie) =>
  pedir(ruta, { method, body: JSON.stringify(datos), headers: { cookie: sesion } });
const galleta = (r: Response) => r.headers.get("set-cookie")!.split(";")[0];
const trabajo = (nom: string, mod: number) =>
  JSON.stringify({ nom, mod, v: JSON.stringify({ nom, mods: [] }) });
const guardar = (id: string, nom: string, mod: number) =>
  pedir(`/api/trabajos/${id}`, { method: "PUT", body: trabajo(nom, mod) });
const lista = async () =>
  (await (await pedir("/api/trabajos")).json()) as {
    rev: string;
    trabajos: { id: string; nom: string }[];
  };

beforeAll(levantar);
afterAll(async () => {
  await apagar();
  fs.rmSync(datos, { recursive: true, force: true });
});

describe("arranque", () => {
  const codigo = (env: Record<string, string>) =>
    new Promise((r) =>
      iniciar({ DATOS_DIR: fs.mkdtempSync(path.join(datos, "x")), ...env }).on("exit", r),
    );
  it("no arranca sin código para el primer usuario ni en Railway sin volumen", async () => {
    expect(await codigo({})).toBe(1);
    expect(await codigo({ CODIGO_INICIAL: "corto" })).toBe(1);
    expect(await codigo({ CODIGO_INICIAL: CODIGO, RAILWAY_ENVIRONMENT: "production" })).toBe(1);
  });
});

describe("primer usuario", () => {
  const crear = (codigo: string, clave = CLAVE) =>
    mandar("/api/primera-vez", "POST", { codigo, usuario: "diego", clave });
  it("solo se crea con el código, y una sola vez", async () => {
    expect((await pedir("")).headers.get("location")).toBe("/admin/primera-vez");
    expect((await crear("otro")).status).toBe(401);
    expect((await crear(CODIGO, "corta")).status).toBe(400);
    const r = await crear(CODIGO);
    expect(r.status).toBe(204);
    expect(r.headers.get("set-cookie")).toMatch(/Path=\/admin; HttpOnly; SameSite=Lax/);
    expect((await crear(CODIGO)).status).toBe(410);
    expect((await pedir("/primera-vez")).headers.get("location")).toBe("/admin/entrar");
  });
});

describe("acceso", () => {
  it("sin sesión no se ve nada", async () => {
    expect((await pedir("")).headers.get("location")).toBe("/admin/entrar");
    for (const r of ["/api/trabajos", "/api/copia", "/api/usuarios", "/api/yo"])
      expect((await pedir(r)).status, r).toBe(401);
    expect((await guardar("a", "x", 1)).status).toBe(401);
    expect((await pedir("/puente.js")).status).toBe(302);
    expect((await pedir("/salud")).status).toBe(200);
    expect((await fetch(`${base}/api/trabajos`)).status).toBe(404);
  });
  it("una firma inventada no entra", async () => {
    const falsa = `taller=1.${Date.now() + 1e9}.${"a".repeat(64)}`;
    expect((await pedir("/api/trabajos", { headers: { cookie: falsa } })).status).toBe(401);
  });
  it("frena a quien prueba claves, sin bloquear a los demás", async () => {
    for (let i = 0; i < 8; i++)
      expect((await entrar(i % 2 ? "diego" : "nadie", "mala", "9.9.9.9")).status).toBe(401);
    expect((await entrar("diego", CLAVE, "9.9.9.9")).status).toBe(429);
    const r = await entrar(" DIEGO ", CLAVE);
    expect(r.status).toBe(204);
    cookie = galleta(r);
    expect((await pedir("")).status).toBe(200);
  });
  it("rechaza cambios pedidos desde otra página", async () => {
    const r = await pedir("/api/trabajos/a", {
      method: "PUT",
      body: trabajo("x", 1),
      headers: { "x-taller": "" },
    });
    expect(r.status).toBe(403);
  });
});

describe("usuarios", () => {
  const NUEVO = { usuario: "taller", clave: "otra-clave-larga" };
  let id = 0;
  let suya = "";
  it("el administrador crea usuarios; no se repiten ni valen claves cortas", async () => {
    expect((await mandar("/api/usuarios", "POST", NUEVO)).status).toBe(204);
    expect((await mandar("/api/usuarios", "POST", { ...NUEVO, usuario: "Taller" })).status).toBe(
      409,
    );
    expect((await mandar("/api/usuarios", "POST", { usuario: "x y", clave: CLAVE })).status).toBe(
      400,
    );
    expect(
      (await mandar("/api/usuarios", "POST", { usuario: "otro", clave: "corta" })).status,
    ).toBe(400);
    const texto = await (await pedir("/api/usuarios")).text();
    expect(texto).not.toContain("clave");
    const todos = JSON.parse(texto) as { id: number; usuario: string; admin: boolean }[];
    expect(todos.map((x) => [x.usuario, x.admin])).toEqual([
      ["diego", true],
      ["taller", false],
    ]);
    id = todos[1].id;
  });
  it("un usuario común usa el cuaderno pero no maneja usuarios", async () => {
    suya = galleta(await entrar(NUEVO.usuario, NUEVO.clave));
    const con = { headers: { cookie: suya } };
    expect((await pedir("/api/trabajos", con)).status).toBe(200);
    expect((await pedir("/api/usuarios", con)).status).toBe(403);
    expect((await mandar("/api/usuarios", "POST", { ...NUEVO, usuario: "zzz" }, suya)).status).toBe(
      403,
    );
    expect((await mandar(`/api/usuarios/${id}`, "DELETE", {}, suya)).status).toBe(403);
  });
  it("cada uno cambia su usuario y su clave, confirmando con la actual", async () => {
    const yo = (datos: object) => mandar("/api/yo", "PUT", { usuario: "taller", ...datos }, suya);
    const con = () => ({ headers: { cookie: suya } });
    expect((await yo({ actual: "no-es-esta-clave", usuario: "german" })).status).toBe(400);
    expect((await yo({ actual: NUEVO.clave, usuario: "Diego" })).status).toBe(409);
    expect((await yo({ actual: NUEVO.clave, clave: "corta" })).status).toBe(400);
    // solo el usuario: la clave sigue igual
    expect((await yo({ actual: NUEVO.clave, usuario: "german", clave: "" })).status).toBe(204);
    expect(await (await pedir("/api/yo", con())).json()).toEqual({
      usuario: "german",
      admin: false,
    });
    expect((await entrar("taller", NUEVO.clave, "2.2.2.2")).status).toBe(401);
    expect((await entrar("german", NUEVO.clave, "2.2.2.2")).status).toBe(204);
    // la clave: cierra las otras sesiones y deja abierta la propia
    const r = await yo({ actual: NUEVO.clave, usuario: "german", clave: "clave-mas-nueva" });
    expect(r.status).toBe(204);
    expect((await pedir("/api/yo", con())).status).toBe(401);
    suya = galleta(r);
    expect((await pedir("/api/yo", con())).status).toBe(200);
  });
  it("si se olvida la clave, el administrador le pone otra", async () => {
    const r = await mandar(`/api/usuarios/${id}/clave`, "PUT", { clave: "la-puso-el-admin" });
    expect(r.status).toBe(204);
    expect((await pedir("/api/yo", { headers: { cookie: suya } })).status).toBe(401);
  });
  it("borrar un usuario lo deja afuera, y nadie se borra a sí mismo", async () => {
    suya = galleta(await entrar("german", "la-puso-el-admin"));
    expect((await mandar(`/api/usuarios/${id}`, "DELETE", {})).status).toBe(204);
    expect((await pedir("/api/trabajos", { headers: { cookie: suya } })).status).toBe(401);
    expect((await mandar("/api/usuarios/1", "DELETE", {})).status).toBe(400);
  });
});

describe("trabajos", () => {
  const T = Date.now() - 100_000;
  it("guarda, avisa si cambió algo y no pisa una versión más nueva", async () => {
    expect((await guardar("a", "Cocina", T)).status).toBe(204);
    const { rev, trabajos } = await lista();
    expect(trabajos).toMatchObject([{ id: "a", nom: "Cocina" }]);
    expect((await pedir(`/api/trabajos?rev=${rev}`)).status).toBe(304);
    expect((await guardar("a", "Vieja", T - 1)).status).toBe(409);
    expect((await guardar("a", "Cocina 2", T + 1)).status).toBe(204);
    expect((await pedir(`/api/trabajos?rev=${rev}`)).status).toBe(200);
  });
  it("rechaza datos con otro formato", async () => {
    for (const body of [
      "{",
      "null",
      '{"mod":1,"v":"{}"}',
      trabajo("x", Date.now() + 9e8),
      trabajo("x", 0),
    ])
      expect((await pedir("/api/trabajos/b", { method: "PUT", body })).status).toBe(400);
    expect(
      (await pedir("/api/trabajos/..%2Fb", { method: "PUT", body: trabajo("x", 1) })).status,
    ).toBe(404);
  });
  it("lo borrado no revive con un cambio viejo, y se recupera cargando una copia", async () => {
    const copia = await (await pedir("/api/copia")).text();
    expect((await pedir("/api/trabajos/a", { method: "DELETE" })).status).toBe(204);
    expect((await lista()).trabajos).toHaveLength(0);
    expect((await guardar("a", "Cocina", T + 2)).status).toBe(410);
    const r = await pedir("/api/copia", { method: "POST", body: copia });
    expect(await r.json()).toEqual({ nuevos: 1 });
    expect((await lista()).trabajos).toMatchObject([{ id: "a", nom: "Cocina 2" }]);
  });
  it("una copia dañada no carga nada", async () => {
    const body = JSON.stringify({
      trabajos: [{ id: "ok", ...JSON.parse(trabajo("ok", T)) }, { id: "mal" }],
    });
    expect((await pedir("/api/copia", { method: "POST", body })).status).toBe(400);
    expect((await lista()).trabajos).toHaveLength(1);
  });
  it("sigue todo después de reiniciar, y hay copia del día", async () => {
    await apagar();
    await levantar();
    expect((await lista()).trabajos).toMatchObject([{ nom: "Cocina 2" }]);
    expect(fs.readdirSync(path.join(datos, "copias"))).toHaveLength(1);
  });
  it("salir borra la sesión del navegador", async () => {
    expect((await pedir("/api/salir", { method: "POST" })).headers.get("set-cookie")).toMatch(
      /taller=; .*Max-Age=0/,
    );
  });
});
