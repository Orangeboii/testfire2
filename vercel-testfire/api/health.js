// GET /api/health -> comprueba que la API responde y que Neon está accesible (sin token, sin datos).
import { db } from "../lib/db.js";
import { send } from "../lib/http.js";

export default async function health(req, res) {
  try {
    const sql = await db();
    await sql.query("SELECT 1");
    return send(res, 200, { ok: true, database: "ok" });
  } catch {
    return send(res, 503, { ok: false, database: "sin conexión" });
  }
}
