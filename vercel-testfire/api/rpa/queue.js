// POST /api/rpa/queue  -> cola de trabajo entre el robot encolador y el robot verificador.
// Patrón Dispatcher / Worker (Work Queue de Blue Prism):
//   enqueue    : el encolador deja un ítem con el paquete del correo (idempotente por run_id)
//   claim      : un verificador toma (bloquea) el siguiente ítem PENDIENTE
//   sent       : el verificador envió el correo; queda ESPERANDO_APROBACION
//   awaiting   : lista los ítems que esperan respuesta del supervisor
//   complete   : se registró la respuesta APROBADO / RECHAZADO
//   retry      : falló un intento; vuelve a PENDIENTE o pasa a EXCEPCION si agotó intentos
//   exception  : error de negocio (paquete inválido, sin respuesta, etc.), no se reintenta
// GET  /api/rpa/queue?run_id=...  -> estado de un ítem (sin el adjunto)
import { db } from "../../lib/db.js";
import { handler, send, badRequest, text, UUID_RE } from "../../lib/http.js";

const LOCK_MINUTES = 10;
const MAX_ATTACHMENT_BYTES = 3_000_000;

function workerId(body) {
  const id = String(body.worker_id || "").trim();
  if (!/^[\w.-]{3,60}$/.test(id)) throw badRequest("worker_id inválido");
  return id;
}

function jobId(body) {
  const id = String(body.job_id || "").trim();
  if (!UUID_RE.test(id)) throw badRequest("job_id debe ser un UUID");
  return id;
}

async function evento(sql, job, action, worker, message) {
  await sql.query(
    `INSERT INTO rpa_cola_eventos (job_id, run_id, action, worker_id, message) VALUES ($1,$2,$3,$4,$5)`,
    [job.job_id, job.run_id, action, worker, text(message, 1000)],
  );
}

function validarPaquete(runId, payload) {
  if (!payload || typeof payload !== "object") throw badRequest("email_payload es obligatorio");
  if (payload.schema !== "rpa-email-v1") throw badRequest("email_payload.schema debe ser rpa-email-v1");
  if (payload.run_id !== runId) throw badRequest("email_payload.run_id no coincide con run_id");
  if (!payload.subject || !payload.body_text) throw badRequest("email_payload necesita subject y body_text");
  const adjunto = payload.attachment;
  if (adjunto) {
    if (!adjunto.filename || !adjunto.content_base64 || !/^[0-9a-f]{64}$/i.test(adjunto.sha256 || "")) {
      throw badRequest("attachment necesita filename, content_base64 y sha256");
    }
    if (Buffer.byteLength(adjunto.content_base64, "base64") > MAX_ATTACHMENT_BYTES) {
      throw badRequest("El adjunto supera 3 MB");
    }
  }
}

const acciones = {
  async enqueue(sql, body) {
    const runId = String(body.run_id || "").trim();
    if (!UUID_RE.test(runId)) throw badRequest("run_id debe ser un UUID");
    validarPaquete(runId, body.email_payload);
    const priority = Math.min(9, Math.max(1, Number.parseInt(body.priority, 10) || 5));
    const inserted = await sql.query(
      `INSERT INTO rpa_cola (run_id, email_payload, priority) VALUES ($1, $2, $3)
       ON CONFLICT (run_id) DO NOTHING RETURNING job_id, run_id, status`,
      [runId, JSON.stringify(body.email_payload), priority],
    );
    const job = inserted[0] || (await sql.query(`SELECT job_id, run_id, status FROM rpa_cola WHERE run_id = $1`, [runId]))[0];
    if (inserted[0]) await evento(sql, job, "enqueue", null, "Ítem creado por el encolador");
    return { status: inserted[0] ? 201 : 200, body: { job_id: job.job_id, status: job.status, duplicate: !inserted[0], mail_payload_saved: true } };
  },

  async claim(sql, body) {
    const worker = workerId(body);
    // Libera ítems bloqueados por un verificador que se cayó a mitad de camino.
    const liberados = await sql.query(
      `UPDATE rpa_cola SET status = CASE WHEN attempts >= max_attempts THEN 'EXCEPCION' ELSE 'PENDIENTE' END,
              locked_by = NULL, locked_at = NULL, updated_at = now(),
              last_error = 'Bloqueo expirado: el verificador no terminó a tiempo'
        WHERE status = 'EN_PROCESO' AND locked_at < now() - ($1 || ' minutes')::interval
        RETURNING job_id, run_id`,
      [String(LOCK_MINUTES)],
    );
    for (const job of liberados) await evento(sql, job, "unlock", null, "Bloqueo expirado");

    const rows = await sql.query(
      `UPDATE rpa_cola SET status = 'EN_PROCESO', locked_by = $1, locked_at = now(), attempts = attempts + 1, updated_at = now()
        WHERE job_id = (SELECT job_id FROM rpa_cola WHERE status = 'PENDIENTE' AND attempts < max_attempts
                         ORDER BY priority, created_at FOR UPDATE SKIP LOCKED LIMIT 1)
        RETURNING job_id, run_id, attempts, max_attempts, email_payload`,
      [worker],
    );
    if (!rows[0]) return { body: { job: null } };
    await evento(sql, rows[0], "claim", worker, `Intento ${rows[0].attempts} de ${rows[0].max_attempts}`);
    return { body: { job: rows[0] } };
  },

  async sent(sql, body) {
    const worker = workerId(body);
    const rows = await sql.query(
      `UPDATE rpa_cola SET status = 'ESPERANDO_APROBACION', locked_by = NULL, locked_at = NULL, sent_at = now(),
              details = $3, last_error = NULL, updated_at = now()
        WHERE job_id = $1 AND status = 'EN_PROCESO' AND locked_by = $2
        RETURNING job_id, run_id, status`,
      [jobId(body), worker, JSON.stringify(body.details || {})],
    );
    if (!rows[0]) throw Object.assign(new Error("El ítem no está bloqueado por este verificador"), { status: 409 });
    await evento(sql, rows[0], "sent", worker, "Correo de aprobación enviado");
    return { body: { status: rows[0].status } };
  },

  async awaiting(sql, body) {
    workerId(body);
    const rows = await sql.query(
      `SELECT job_id, run_id, sent_at, email_payload->>'subject' AS subject, email_payload->>'recipient' AS recipient
         FROM rpa_cola WHERE status = 'ESPERANDO_APROBACION' ORDER BY sent_at LIMIT 50`,
    );
    return { body: { jobs: rows } };
  },

  async complete(sql, body) {
    const decision = String(body.decision || "").toUpperCase();
    if (!["APROBADO", "RECHAZADO"].includes(decision)) throw badRequest("decision debe ser APROBADO o RECHAZADO");
    const worker = workerId(body);
    const rows = await sql.query(
      `UPDATE rpa_cola SET status = 'COMPLETADO', decision = $2, finished_at = now(), updated_at = now(),
              details = COALESCE(details, '{}'::jsonb) || $3::jsonb
        WHERE job_id = $1 AND status = 'ESPERANDO_APROBACION'
        RETURNING job_id, run_id, status, decision`,
      [jobId(body), decision, JSON.stringify(body.details || {})],
    );
    if (!rows[0]) throw Object.assign(new Error("El ítem no está esperando aprobación"), { status: 409 });
    await evento(sql, rows[0], "complete", worker, `Supervisor respondió ${decision}`);
    return { body: { status: rows[0].status, decision } };
  },

  async retry(sql, body) {
    const worker = workerId(body);
    const rows = await sql.query(
      `UPDATE rpa_cola SET status = CASE WHEN attempts >= max_attempts THEN 'EXCEPCION' ELSE 'PENDIENTE' END,
              finished_at = CASE WHEN attempts >= max_attempts THEN now() END,
              locked_by = NULL, locked_at = NULL, last_error = $3, updated_at = now()
        WHERE job_id = $1 AND status = 'EN_PROCESO' AND locked_by = $2
        RETURNING job_id, run_id, status, attempts, max_attempts`,
      [jobId(body), worker, text(body.error, 1000) || "Error sin detalle"],
    );
    if (!rows[0]) throw Object.assign(new Error("El ítem no está bloqueado por este verificador"), { status: 409 });
    await evento(sql, rows[0], "retry", worker, `${body.error || ""} -> ${rows[0].status}`);
    return { body: { status: rows[0].status, attempts: rows[0].attempts, max_attempts: rows[0].max_attempts } };
  },

  async exception(sql, body) {
    const worker = workerId(body);
    const rows = await sql.query(
      `UPDATE rpa_cola SET status = 'EXCEPCION', locked_by = NULL, locked_at = NULL, finished_at = now(),
              last_error = $3, updated_at = now()
        WHERE job_id = $1 AND ((status = 'EN_PROCESO' AND locked_by = $2) OR status = 'ESPERANDO_APROBACION')
        RETURNING job_id, run_id, status`,
      [jobId(body), worker, text(body.error, 1000) || "Excepción sin detalle"],
    );
    if (!rows[0]) throw Object.assign(new Error("El ítem no se puede marcar como excepción"), { status: 409 });
    await evento(sql, rows[0], "exception", worker, body.error);
    return { body: { status: rows[0].status } };
  },
};

export default handler(["GET", "POST"], async (req, res, body) => {
  const sql = await db();
  if (req.method === "GET") {
    const runId = new URL(req.url, "http://localhost").searchParams.get("run_id") || "";
    if (!UUID_RE.test(runId)) throw badRequest("run_id debe ser un UUID");
    const rows = await sql.query(
      `SELECT job_id, run_id, status, attempts, max_attempts, decision, last_error, locked_by, created_at, sent_at, finished_at
         FROM rpa_cola WHERE run_id = $1`,
      [runId],
    );
    const eventos = rows[0]
      ? await sql.query(`SELECT action, worker_id, message, created_at FROM rpa_cola_eventos WHERE job_id = $1 ORDER BY id`, [rows[0].job_id])
      : [];
    return send(res, rows[0] ? 200 : 404, { ok: Boolean(rows[0]), job: rows[0] || null, eventos });
  }
  const accion = acciones[body.action];
  if (!accion) throw badRequest("action debe ser: " + Object.keys(acciones).join(", "));
  const result = await accion(sql, body);
  return send(res, result.status || 200, { ok: true, ...result.body });
});
