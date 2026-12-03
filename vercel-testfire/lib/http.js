// Utilidades HTTP comunes: autenticación por token, lectura del cuerpo y respuestas JSON.
import { timingSafeEqual } from "node:crypto";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

function sameSecret(given, expected) {
  if (!given || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Acepta el secreto en "Authorization: Bearer <token>".
// RPA_API_SECRET es el secreto único; se aceptan también los nombres antiguos del proyecto.
export function authorized(req) {
  const header = String(req.headers?.authorization || "");
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const secrets = [process.env.RPA_API_SECRET, process.env.RPA_QUEUE_SECRET, process.env.VERCEL_WEBHOOK_SECRET]
    .filter((s) => s && s.length >= 16);
  return secrets.some((secret) => sameSecret(token, secret));
}

export async function readJson(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4_000_000) throw Object.assign(new Error("Cuerpo demasiado grande"), { status: 413 });
    chunks.push(chunk);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

export function text(value, max = 500) {
  return value === undefined || value === null ? null : String(value).slice(0, max);
}

// Envuelve un handler: valida token, parsea JSON y transforma errores en respuestas claras.
export function handler(methods, fn) {
  return async (req, res) => {
    if (!methods.includes(req.method)) return send(res, 405, { ok: false, error: "Método no permitido" });
    if (!authorized(req)) return send(res, 401, { ok: false, error: "Token inválido o ausente" });
    try {
      const body = req.method === "GET" ? {} : await readJson(req);
      return await fn(req, res, body);
    } catch (error) {
      const status = error.status || (error instanceof SyntaxError ? 400 : 500);
      if (status >= 500) console.error(error);
      return send(res, status, { ok: false, error: status >= 500 ? "Error interno del servidor" : error.message });
    }
  };
}

export function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}
