# Design GR — reglas del repo

## Producto

- Landing de Design GR, carpintería de muebles a medida (cliente real). Su mueble principal son los escritorios a medida: la landing pone el énfasis ahí.
- Tiene que ser simple para gente grande que pide un mueble: pocas cosas, textos cortos y claros en español rioplatense.
- El configurador 3D arma un despiece (`src/lib/despiece.ts`) que el taller usa para cortar. El escritorio sigue las reglas de armado reales del taller: no cambiar esas medidas sin confirmarlo con el cliente.

## Stack

- React 19 + TypeScript, TanStack Start, Tailwind 4, three.js. Deploy en Vercel (vista previa por PR).

## Cuaderno del taller (`taller/`)

- Herramienta interna del taller, aparte de la landing: servidor Node propio, pensado para Railway. No se publica con Vercel. Ver `taller/README.md`.
- Las reglas de medidas salen de las hojas del cliente: no cambiarlas sin confirmarlo con él.

## Flujo de trabajo

- Cada cambio en una rama + PR. Vercel arma una vista previa por PR; Diego la prueba en el celular y hace el merge.
- `master` = producción (la rama `main` es vieja, no se usa).
- Antes de cerrar una tarea: `npm run check` sin errores (lint + typecheck + tests + build).

## CI (GitHub Actions)

- Cada PR corre `.github/workflows/ci.yml`, que usa el CI compartido de `DieegoF/diegodev-ci` (`node-web.yml`). Los pasos se cambian allá, no acá.
- Un PR no está terminado hasta que el CI esté en verde. Si falla, leé el log del paso que falló, corregí, pusheá y repetí hasta que pase. Recién ahí pasale a Diego el link de la vista previa de Vercel.
- Si tocás el despiece, los precios o el configurador, sumá o actualizá el test en `tests/`.
- No desactives reglas de lint ni borres tests para que el CI pase: arreglá la causa.
