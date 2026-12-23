import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLAVE = "clave-de-prueba";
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
  proceso = iniciar({ TALLER_CLAVE: CLAVE, SESION_SECRETO: "x".repeat(40) });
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
  fetch(base + ruta, {
    redirect: "manual",
    ...o,
    headers: { "x-taller": "1", cookie, "x-real-ip": o.ip ?? "1.1.1.1", ...o.headers },
  });
const entrar = (clave: string, ip?: string) =>
  pedir("/api/entrar", { method: "POST", body: JSON.stringify({ clave }), ip });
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
  const codigo = (env: Record<string, string>) => new Promise((r) => iniciar(env).on("exit", r));
  it("no arranca sin clave, con clave corta ni en Railway sin volumen", async () => {
    const SESION_SECRETO = "x".repeat(40);
    expect(await codigo({ SESION_SECRETO })).toBe(1);
    expect(await codigo({ TALLER_CLAVE: "corta", SESION_SECRETO })).toBe(1);
    expect(
      await codigo({ TALLER_CLAVE: CLAVE, SESION_SECRETO, RAILWAY_ENVIRONMENT: "production" }),
    ).toBe(1);
  });
});

describe("acceso", () => {
  it("sin clave no se ve nada", async () => {
    expect((await pedir("/")).headers.get("location")).toBe("/entrar");
    for (const r of ["/api/trabajos", "/api/copia"]) expect((await pedir(r)).status).toBe(401);
    expect((await guardar("a", "x", 1)).status).toBe(401);
    expect((await pedir("/puente.js")).status).toBe(302);
    expect((await pedir("/salud")).status).toBe(200);
  });
  it("una firma inventada no entra", async () => {
    const r = await pedir("/api/trabajos", {
      headers: { cookie: `taller=${Date.now() + 1e9}.${"a".repeat(64)}` },
    });
    expect(r.status).toBe(401);
  });
  it("frena a quien prueba claves, sin bloquear a los demás", async () => {
    for (let i = 0; i < 8; i++) expect((await entrar("mala", "9.9.9.9")).status).toBe(401);
    expect((await entrar(CLAVE, "9.9.9.9")).status).toBe(429);
    const r = await entrar(CLAVE);
    expect(r.status).toBe(204);
    const c = r.headers.get("set-cookie")!;
    expect(c).toMatch(/HttpOnly; SameSite=Lax/);
    cookie = c.split(";")[0];
    expect((await pedir("/")).status).toBe(200);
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
