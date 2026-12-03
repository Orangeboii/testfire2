// POST /api/rpa/corridas  -> guarda (o actualiza) el resultado de una corrida del robot.
// GET  /api/rpa/corridas  -> últimas corridas con el estado de su verificación en la cola.
import { db } from "../../lib/db.js";
import { handler, send, badRequest, text, UUID_RE } from "../../lib/http.js";

const STATUS = new Set(["OK", "WARNING", "ERROR"]);

function count(value) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

async function guardar(res, body) {
  const runId = String(body.run_id || "").trim();
  if (!UUID_RE.test(runId)) throw badRequest("run_id debe ser un UUID");
  const status = String(body.status || "").toUpperCase();
  if (!STATUS.has(status)) throw badRequest("status debe ser OK, WARNING o ERROR");

  // Minimización de datos: solo se guardan las transacciones y los conteos, no credenciales.
  const payload = {
    web_transactions: Array.isArray(body.web_transactions) ? body.web_transactions.slice(0, 500) : [],
    api_transactions: Array.isArray(body.api_transactions) ? body.api_transactions.slice(0, 500) : [],
    api_message: text(body.api_message, 1000),
  };

  const sql = await db();
  const rows = await sql.query(
    `INSERT INTO rpa_corridas (run_id, status, usuario, dispositivo, started_at, finished_at, web_rows, api_rows,
                               api_http_status, validation_result, excel_result, feedback_result, payload)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (run_id) DO UPDATE SET
       status = EXCLUDED.status, finished_at = EXCLUDED.finished_at, web_rows = EXCLUDED.web_rows,
       api_rows = EXCLUDED.api_rows, api_http_status = EXCLUDED.api_http_status,
       validation_result = EXCLUDED.validation_result, excel_result = EXCLUDED.excel_result,
       feedback_result = EXCLUDED.feedback_result, payload = EXCLUDED.payload, received_at = now()
     RETURNING run_id, (xmax = 0) AS inserted`,
    [
      runId, status, text(body.user, 100), text(body.device, 100), text(body.started_at, 40), text(body.finished_at, 40),
      count(body.web_rows ?? payload.web_transactions.length), count(body.api_rows ?? payload.api_transactions.length),
      text(body.api_http_status, 10), text(body.validation_result), text(body.excel_result), text(body.feedback_result),
      JSON.stringify(payload),
    ],
  );
  return send(res, 201, { ok: true, saved: true, run_id: rows[0].run_id, inserted: rows[0].inserted });
}

async function listar(req, res) {
  const url = new URL(req.url, "http://localhost");
  const limit = Math.min(200, Math.max(1, count(url.searchParams.get("limit")) || 50));
  const sql = await db();
  const corridas = await sql.query(
    `SELECT c.run_id, c.status, c.usuario, c.dispositivo, c.started_at, c.finished_at, c.web_rows, c.api_rows,
            c.validation_result, c.received_at,
            q.status AS cola_status, q.decision, q.attempts, q.last_error, q.sent_at, q.finished_at AS cola_finished_at
       FROM rpa_corridas c
       LEFT JOIN rpa_cola q ON q.run_id = c.run_id
      ORDER BY c.received_at DESC
      LIMIT $1`,
    [limit],
  );
  const resumen = await sql.query(`SELECT status, count(*)::int AS total FROM rpa_cola GROUP BY status`);
  return send(res, 200, { ok: true, corridas, cola: Object.fromEntries(resumen.map((r) => [r.status, r.total])) });
}

export default handler(["GET", "POST"], (req, res, body) =>
  req.method === "POST" ? guardar(res, body) : listar(req, res),
);
