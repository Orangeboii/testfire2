// Servidor local para probar la API sin desplegar en Vercel.
// Uso:  DATABASE_URL=pglite:memory RPA_API_SECRET=<16+ caracteres> node dev/server-local.mjs
// (si DATABASE_URL apunta a Neon, prueba contra la base real).
import http from "node:http";
import { readFile } from "node:fs/promises";
import corridas from "../api/rpa/corridas.js";
import queue from "../api/rpa/queue.js";
import health from "../api/health.js";
import conciliacion from "../api/rpa/conciliacion.js";
import tablas from "../api/rpa/tablas.js";

const routes = { "/api/rpa/corridas": corridas, "/api/rpa/queue": queue, "/api/rpa/conciliacion": conciliacion, "/api/rpa/tablas": tablas, "/api/health": health };
const port = Number(process.env.PORT || 3000);

http.createServer(async (req, res) => {
  const pathname = new URL(req.url, "http://localhost").pathname;
  const route = routes[pathname];
  if (route) return route(req, res);
  if (pathname === "/" || pathname === "/index.html") {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.end(await readFile(new URL("../public/index.html", import.meta.url)));
  }
  res.statusCode = 404;
  res.end("No encontrado");
}).listen(port, "127.0.0.1", () => console.log(`API local en http://127.0.0.1:${port}`));
