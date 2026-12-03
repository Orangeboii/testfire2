// POST /api/rpa/conciliacion -> reemplaza la escritura en MariaDB (XAMPP).
// Guarda en Neon, en una sola llamada e idempotente por run_id:
//   * movimientos  -> rpa_transacciones (registro único por id_transaccion, sin duplicar)
//   * conciliacion -> rpa_conciliacion  (resultado contra el maestro)
//   * pasos        -> rpa_log_pasos     (bitácora de la corrida)
// Responde cuántas transacciones eran nuevas, cuántas ya estaban registradas y cuáles chocan
// con un registro anterior (mismo ID, datos distintos).
// GET /api/rpa/conciliacion?run_id=... -> conciliación y bitácora de una corrida.
import { db } from "../../lib/db.js";
import { handler, send, badRequest, text, UUID_RE } from "../../lib/http.js";

const ESTADOS = new Set(["COINCIDE", "DIFERENCIA", "NO_EN_MAESTRO", "NO_EN_TESTFIRE", "DUPLICADO_WEB", "DUPLICADO_MAESTRO"]);
const PASO_ESTADOS = new Set(["OK", "WARNING", "ERROR"]);

function numero(valor) {
  if (valor === null || valor === undefined || valor === "") return null;
  const n = Number(String(valor).replace(/[$,\s]/g, ""));
  return Number.isFinite(n) && Math.abs(n) < 1e17 ? n.toFixed(2) : null; // NUMERIC(20,2)
}

const mismaTransaccion = (a, b) =>
  ["fecha_hora", "cuenta", "accion", "monto"].every((k) => String(a[k]).trim() === String(b[k]).trim());

async function guardar(res, body) {
  const runId = String(body.run_id || "").trim();
  if (!UUID_RE.test(runId)) throw badRequest("run_id debe ser un UUID");
  const usuario = text(body.user, 100);
  const dispositivo = text(body.device, 100);

  // 1) Normalizar movimientos y descartar duplicados dentro del mismo envío.
  const movimientos = new Map();
  for (const m of Array.isArray(body.movimientos) ? body.movimientos.slice(0, 2000) : []) {
    const fila = {
      id_transaccion: text(m.id_transaccion, 100)?.trim(), fecha_hora: text(m.fecha_hora, 64) ?? "",
      cuenta: text(m.cuenta, 100) ?? "", accion: text(m.accion, 64) ?? "", monto: text(m.monto, 64) ?? "",
    };
    if (!fila.id_transaccion) throw badRequest("Cada movimiento necesita id_transaccion");
    if (!movimientos.has(fila.id_transaccion)) movimientos.set(fila.id_transaccion, fila);
  }
  const ids = [...movimientos.keys()];
  const sql = await db();

  // 2) "Is Item In Queue": ¿qué IDs ya existen en el registro histórico?
  const existentes = ids.length
    ? await sql.query(`SELECT id_transaccion, fecha_hora, cuenta, accion, monto, primera_corrida
                         FROM rpa_transacciones WHERE id_transaccion = ANY($1::text[])`, [ids])
    : [];
  const previo = new Map(existentes.map((r) => [r.id_transaccion, r]));
  const nuevas = [];
  const repetidas = [];
  const conflictos = [];
  for (const fila of movimientos.values()) {
    const antes = previo.get(fila.id_transaccion);
    if (!antes) nuevas.push(fila);
    else if (mismaTransaccion(antes, fila)) repetidas.push(fila.id_transaccion);
    else conflictos.push({ ...fila, antes });
  }

  if (nuevas.length) {
    await sql.query(
      `INSERT INTO rpa_transacciones (id_transaccion, fecha_hora, cuenta, accion, monto, monto_num, primera_corrida, ultima_corrida)
       SELECT r.id_transaccion, r.fecha_hora, r.cuenta, r.accion, r.monto, r.monto_num, $2::uuid, $2::uuid
         FROM jsonb_to_recordset($1::jsonb) AS r(id_transaccion text, fecha_hora text, cuenta text, accion text, monto text, monto_num numeric)
       ON CONFLICT (id_transaccion) DO NOTHING`,
      [JSON.stringify(nuevas.map((f) => ({ ...f, monto_num: numero(f.monto) }))), runId],
    );
  }
  if (repetidas.length) {
    // Reenviar la misma corrida no suma otra "vista".
    await sql.query(
      `UPDATE rpa_transacciones SET veces_vista = veces_vista + 1, ultima_corrida = $2, updated_at = now()
        WHERE id_transaccion = ANY($1::text[]) AND ultima_corrida <> $2`,
      [repetidas, runId],
    );
  }

  // 3) Conciliación (idempotente por run_id + id_transaccion + estado) + conflictos históricos.
  const filas = [];
  for (const c of Array.isArray(body.conciliacion) ? body.conciliacion.slice(0, 4000) : []) {
    const estado = String(c.estado || "").toUpperCase();
    if (!ESTADOS.has(estado)) throw badRequest("estado de conciliación inválido: " + estado);
    filas.push({
      id_transaccion: text(c.id_transaccion, 100) ?? "", fecha_hora: text(c.fecha_hora, 64), cuenta: text(c.cuenta, 100),
      accion: text(c.accion, 64), monto: text(c.monto, 64), monto_maestro: numero(c.monto_maestro),
      diferencia: numero(c.diferencia), estado, mensaje: text(c.mensaje, 255),
    });
  }
  for (const c of conflictos) {
    filas.push({
      id_transaccion: c.id_transaccion, fecha_hora: c.fecha_hora, cuenta: c.cuenta, accion: c.accion, monto: c.monto,
      monto_maestro: null, diferencia: null, estado: "CONFLICTO_HISTORICO",
      mensaje: text(`Ya registrado en la corrida ${c.antes.primera_corrida} con datos distintos (${c.antes.accion} ${c.antes.monto}); no se sobrescribe`, 255),
    });
  }
  // Una fila por (id_transaccion, estado): Postgres no permite tocar la misma fila dos veces en un INSERT.
  const unicas = [...new Map(filas.map((f) => [f.id_transaccion + "|" + f.estado, f])).values()];
  filas.length = 0;
  filas.push(...unicas);
  if (filas.length) {
    await sql.query(
      `INSERT INTO rpa_conciliacion (run_id, id_transaccion, fecha_hora, cuenta, accion, monto, monto_maestro, diferencia, estado, mensaje,
                                     usuario, dispositivo)
       SELECT $2::uuid, r.id_transaccion, r.fecha_hora, r.cuenta, r.accion, r.monto, r.monto_maestro, r.diferencia, r.estado, r.mensaje,
              $3, $4
         FROM jsonb_to_recordset($1::jsonb) AS r(id_transaccion text, fecha_hora text, cuenta text, accion text, monto text,
                                                monto_maestro numeric, diferencia numeric, estado text, mensaje text)
       ON CONFLICT (run_id, id_transaccion, estado) DO UPDATE SET
         monto = EXCLUDED.monto, monto_maestro = EXCLUDED.monto_maestro, diferencia = EXCLUDED.diferencia, mensaje = EXCLUDED.mensaje,
         usuario = EXCLUDED.usuario, dispositivo = EXCLUDED.dispositivo`,
      [JSON.stringify(filas), runId, usuario, dispositivo],
    );
  }

  // 4) Bitácora de pasos.
  const pasos = (Array.isArray(body.pasos) ? body.pasos.slice(0, 50) : []).map((p) => {
    const estado = String(p.estado || "OK").toUpperCase();
    if (!PASO_ESTADOS.has(estado)) throw badRequest("estado de paso inválido: " + estado);
    if (!p.paso) throw badRequest("Cada paso necesita nombre");
    return { paso: text(p.paso, 120), estado, mensaje: text(p.mensaje, 500), bot: text(p.bot, 120),
             ubicacion: text(p.ubicacion, 300), detalle_tecnico: text(p.detalle_tecnico, 500) };
  });
  if (pasos.length) {
    await sql.query(
      `INSERT INTO rpa_log_pasos (run_id, paso, estado, mensaje, usuario, dispositivo, bot, ubicacion, detalle_tecnico)
       SELECT $2::uuid, r.paso, r.estado, r.mensaje, $3, $4, r.bot, r.ubicacion, r.detalle_tecnico
         FROM jsonb_to_recordset($1::jsonb) AS r(paso text, estado text, mensaje text, bot text, ubicacion text, detalle_tecnico text)
       ON CONFLICT (run_id, paso) DO UPDATE SET estado = EXCLUDED.estado, mensaje = EXCLUDED.mensaje, bot = EXCLUDED.bot,
         ubicacion = EXCLUDED.ubicacion, detalle_tecnico = EXCLUDED.detalle_tecnico, created_at = now()`,
      [JSON.stringify(pasos), runId, usuario, dispositivo],
    );
  }

  return send(res, 201, {
    ok: true, saved: true, run_id: runId,
    transacciones: { recibidas: movimientos.size, nuevas: nuevas.length, ya_registradas: repetidas.length, conflictos: conflictos.length },
    conflictos: conflictos.slice(0, 20).map((c) => c.id_transaccion),
    conciliacion_guardada: filas.length, pasos_guardados: pasos.length,
  });
}

async function consultar(req, res) {
  const runId = new URL(req.url, "http://localhost").searchParams.get("run_id") || "";
  if (!UUID_RE.test(runId)) throw badRequest("run_id debe ser un UUID");
  const sql = await db();
  const resumen = await sql.query(
    `SELECT estado, count(*)::int AS total FROM rpa_conciliacion WHERE run_id = $1 GROUP BY estado ORDER BY estado`, [runId]);
  const pasos = await sql.query(
    `SELECT paso, estado, mensaje, created_at FROM rpa_log_pasos WHERE run_id = $1 ORDER BY id`, [runId]);
  const alertas = await sql.query(
    `SELECT id_transaccion, estado, mensaje FROM rpa_conciliacion WHERE run_id = $1 AND estado <> 'COINCIDE' ORDER BY id LIMIT 100`, [runId]);
  return send(res, 200, { ok: true, resumen, pasos, alertas });
}

export default handler(["GET", "POST"], (req, res, body) => (req.method === "POST" ? guardar(res, body) : consultar(req, res)));
