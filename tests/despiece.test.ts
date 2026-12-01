// Tests del despiece: es lo que el taller usa para cortar, así que no se puede romper sin darse cuenta.
import { describe, it, expect } from "vitest";
import {
  agrupar,
  despieceEscritorio,
  entraEnPlaca,
  fichaSchema,
  resumenFicha,
  resumenPlacas,
  PLACA_MM,
  type EscritorioParams,
  type Pieza,
} from "../src/lib/despiece";

const medida = (f: ReturnType<typeof despieceEscritorio>, nombre: string) => {
  const p = f.piezas.find((x) => x.pieza === nombre);
  return p && { largo: p.largo, ancho: p.ancho, cant: p.cant };
};

// Escritorio de referencia del taller: 140 × 78 × 55, cajonera de 4 y columna con 1 estante.
const base: EscritorioParams = {
  W: 140,
  H: 78,
  D: 55,
  n: 4,
  e: 1,
  r: 0,
  izq: "cajonera",
  der: "estantes",
  modulo: 35,
  m: "Blanco",
  mt: "",
  mf: "",
};

describe("escritorio con las reglas del taller (lista de SketchCut)", () => {
  const f = despieceEscritorio(base, "escritorio de prueba");

  it("da las mismas medidas que la lista real del taller", () => {
    expect(medida(f, "Tapa")).toEqual({ largo: 1400, ancho: 550, cant: 1 });
    expect(medida(f, "Lateral")).toEqual({ largo: 762, ancho: 514, cant: 4 });
    expect(medida(f, "Faja superior")).toEqual({ largo: 314, ancho: 120, cant: 4 });
    expect(medida(f, "Piso y estante")).toEqual({ largo: 514, ancho: 314, cant: 3 });
    expect(medida(f, "Frente de cajón")).toEqual({ largo: 308, ancho: 155, cant: 4 });
    expect(medida(f, "Lateral de cajón")).toEqual({ largo: 400, ancho: 100, cant: 8 });
    expect(medida(f, "Interior de cajón")).toEqual({ largo: 252, ancho: 100, cant: 8 });
  });

  it("es una ficha válida para guardar y mandar al taller", () => {
    expect(fichaSchema.safeParse(f).success).toBe(true);
    expect(f.origen).toBe("taller");
  });

  it("el resumen del mensaje de WhatsApp cuenta piezas, placas y canto", () => {
    expect(resumenFicha(f)).toMatch(/^\d+ piezas · ~\d+ placas? de 18 mm · \d+ m de canto$/);
  });

  it("con patas en los dos lados no lleva cajones ni pisos", () => {
    const g = despieceEscritorio({ ...base, izq: "pata", der: "pata" }, "x");
    expect(medida(g, "Lateral")?.cant).toBe(2);
    expect(medida(g, "Frente de cajón")).toBeUndefined();
    expect(medida(g, "Piso y estante")).toBeUndefined();
  });

  it("las repisas suman soportes", () => {
    const g = despieceEscritorio({ ...base, r: 2 }, "x");
    expect(medida(g, "Repisa")?.cant).toBe(2);
    expect(g.herrajes.find((h) => h.nombre === "Soportes de repisa")?.cant).toBe(4);
  });
});

describe("cálculos de placa", () => {
  const p = (pieza: string, largo: number, ancho: number, cant = 1): Pieza => ({
    pieza,
    material: "Blanco",
    esp: 18,
    largo,
    ancho,
    cant,
  });

  it("sabe si una pieza sale de una sola placa", () => {
    expect(entraEnPlaca({ largo: PLACA_MM.largo, ancho: PLACA_MM.ancho })).toBe(true);
    expect(entraEnPlaca({ largo: PLACA_MM.largo + 1, ancho: 500 })).toBe(false);
  });

  it("agrupa piezas iguales sumando la cantidad", () => {
    const g = agrupar([p("Estante", 500, 300, 2), p("Estante", 500, 300, 3), p("Tapa", 1400, 550)]);
    expect(g).toHaveLength(2);
    expect(g.find((x) => x.pieza === "Estante")?.cant).toBe(5);
  });

  it("estima placas con desperdicio y nunca menos de una", () => {
    expect(resumenPlacas([p("Chica", 100, 100)])[0].placas).toBe(1);
    // 6 placas enteras de superficie, más el 15% de desperdicio, son 7
    expect(resumenPlacas([p("Entera", PLACA_MM.largo, PLACA_MM.ancho, 6)])[0].placas).toBe(7);
  });
});
