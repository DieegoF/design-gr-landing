import { defineConfig } from "nitro/config";

// El cuaderno del taller corre en Railway (carpeta taller/). Vercel deriva /admin ahí,
// así usa el mismo dominio que la landing.
const TALLER = "https://taller-production-fe77f623.up.railway.app";

export default defineConfig({
  routeRules: {
    "/admin": { proxy: `${TALLER}/admin` },
    "/admin/**": { proxy: `${TALLER}/admin/**` },
  },
});
