# Cuaderno del taller

Editor 2D para que Design.gr deje de hacer en papel los bocetos y las listas de corte. Es una herramienta interna, aparte de la landing: entra con una clave y no aparece en Google.

- `servidor.mjs`: servidor Node sin framework. Clave compartida, trabajos en SQLite y una copia por día.
- `publico/index.html`: el cuaderno (planta, mueble, cortes, croquis y PDF).
- `publico/puente.js`: guarda y trae los trabajos. Sin internet, los cambios quedan en el navegador y suben al volver.
- Tests del servidor: `tests/taller.test.ts` (corren con `npm test` en la raíz).

## Probarlo en la compu

Necesita Node 24.

```
cd taller
npm install
cp .env.example .env.local   # completar TALLER_CLAVE y SESION_SECRETO
npm run dev                  # http://localhost:3000
```

## Subirlo a Railway

1. Proyecto nuevo → servicio desde este repo.
2. Settings: Root Directory `/taller`, Watch Paths `/taller/**`, Healthcheck Path `/salud`, 1 sola réplica.
3. Agregar un **volumen** montado en `/data`. Sin volumen no arranca, para no perder trabajos en un deploy.
4. Variables: `TALLER_CLAVE` (10 caracteres o más) y `SESION_SECRETO` (`openssl rand -hex 32`).
5. Generar el dominio y activar las copias automáticas del volumen.

Cambiar `TALLER_CLAVE` cierra la sesión en todos los equipos.

## Copias

- El servidor deja una copia diaria de la base en `copias/`, dentro del volumen, y conserva 14.
- "Descargar copia", en Trabajos, baja todo a un archivo. "Cargar copia" lo restaura: no pisa cambios más nuevos y recupera lo borrado.
- Un trabajo borrado se elimina del todo a los 30 días.

## Medidas

Las reglas de los cajones salen de las hojas de Design.gr. Los bajos con puertas están **estimados**: no cambiarlos ni sacar el aviso sin confirmarlo con el cliente.
