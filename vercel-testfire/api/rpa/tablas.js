// GET /api/rpa/tablas?tabla=<nombre>[&run_id=<uuid>][&limit=200]
// Devuelve las 4 tablas que tenía MariaDB (caso2_rpa) con sus mismos nombres de columnas, leídas desde Neon.
// Así el panel web muestra lo mismo que antes se veía en phpMyAdmin.
import { db } from "../../lib/db.js";
import { handler, send, badRequest, UUID_RE } from "../../lib/http.js";

// Solo consultas fijas: el nombre de la tabla nunca se inserta en el SQL.
const TABLAS = {
  rpa_corridas: {
    columnas: ["corrida_id", "usuario_windows", "dispositivo", "inicio", "termino", "estado", "filas_extraidas"],
    sql: `SELECT run_id AS corrida_id, usuario AS usuario_windows, dispositivo, started_at AS inicio,
                 finished_at AS termino, status AS estado, web_rows AS filas_extraidas
            FROM rpa_corridas WHERE ($1::uuid IS NULL OR run_id = $1) ORDER BY received_at DESC LIMIT $2`,
  },
  conciliacion_transacciones: {
    columnas: ["corrida_id", "id_transaccion", "fecha_hora", "cuenta", "accion", "monto", "estado_conciliacion",
               "ejecutado_por", "maquina", "fecha_ejecucion"],
    sql: `SELECT corrida_id, id_transaccion, fecha_hora, cuenta, accion, monto, estado_conciliacion,
                 ejecutado_por, maquina, fecha_ejecucion
            FROM conciliacion_transacciones WHERE ($1::uuid IS NULL OR corrida_id = $1)
           ORDER BY fecha_ejecucion DESC, id_transaccion DESC LIMIT $2`,
  },
  rpa_conciliacion_master: {
    columnas: ["id", "corrida_id", "id_transaccion", "fecha_hora", "cuenta", "accion", "monto", "monto_maestro",
               "diferencia", "estado_conciliacion", "mensaje", "ejecutado_por", "dispositivo", "fecha_ejecucion"],
    sql: `SELECT id, corrida_id, id_transaccion, fecha_hora, cuenta, accion, monto, monto_maestro, diferencia,
                 estado_conciliacion, mensaje, ejecutado_por, dispositivo, fecha_ejecucion
            FROM rpa_conciliacion_master WHERE ($1::uuid IS NULL OR corrida_id = $1) ORDER BY id DESC LIMIT $2`,
  },
  rpa_log_pasos: {
    columnas: ["log_id", "corrida_id", "paso", "dispositivo", "usuario_windows", "fecha_hora", "estado", "mensaje"],
    sql: `SELECT id AS log_id, run_id AS corrida_id, paso, dispositivo, usuario AS usuario_windows,
                 created_at AS fecha_hora, estado, mensaje
            FROM rpa_log_pasos WHERE ($1::uuid IS NULL OR run_id = $1) ORDER BY id DESC LIMIT $2`,
  },
  // No existía en MariaDB: los pasos con ERROR y DÓNDE ocurrieron (bot, parte del paso, excepción y línea).
  errores: {
    columnas: ["fecha_hora", "corrida_id", "bot", "paso", "ubicacion", "mensaje", "detalle_tecnico"],
    sql: `SELECT created_at AS fecha_hora, run_id AS corrida_id, bot, paso, ubicacion, mensaje, detalle_tecnico
            FROM rpa_log_pasos WHERE estado = 'ERROR' AND ($1::uuid IS NULL OR run_id = $1) ORDER BY id DESC LIMIT $2`,
  },
};

async function consultar(req, res) {
  const q = new URL(req.url, "http://localhost").searchParams;
  const nombre = q.get("tabla") || "";
  const tabla = TABLAS[nombre];
  if (!tabla) throw badRequest("tabla debe ser una de: " + Object.keys(TABLAS).join(", "));
  const runId = q.get("run_id") || null;
  if (runId && !UUID_RE.test(runId)) throw badRequest("run_id debe ser un UUID");
  const limite = Math.min(Math.max(parseInt(q.get("limit") || "200", 10) || 200, 1), 1000);
  const sql = await db();
  const filas = await sql.query(tabla.sql, [runId, limite]);
  return send(res, 200, { ok: true, tabla: nombre, columnas: tabla.columnas, total: filas.length, filas });
}

export default handler(["GET"], (req, res) => consultar(req, res));
