-- Esquema Neon (PostgreSQL) para el proyecto RPA TestFire.
-- Se ejecuta automáticamente la primera vez que la API recibe una petición
-- (ver lib/db.js) o manualmente desde la consola SQL de Neon.

-- Historial de corridas que reporta el robot encolador (Rocketbot EP2_TestFire).
CREATE TABLE IF NOT EXISTS rpa_corridas (
    run_id           UUID PRIMARY KEY,
    status           TEXT NOT NULL CHECK (status IN ('OK', 'WARNING', 'ERROR')),
    usuario          TEXT,
    dispositivo      TEXT,
    started_at       TEXT,
    finished_at      TEXT,
    web_rows         INTEGER NOT NULL DEFAULT 0,
    api_rows         INTEGER NOT NULL DEFAULT 0,
    api_http_status  TEXT,
    validation_result TEXT,
    excel_result     TEXT,
    feedback_result  TEXT,
    payload          JSONB,
    received_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Cola de trabajo (equivalente a una "Work Queue" de Blue Prism).
-- Estados:
--   PENDIENTE             -> esperando que un verificador la tome
--   EN_PROCESO            -> bloqueada por un verificador (locked_by / locked_at)
--   ESPERANDO_APROBACION  -> correo enviado al supervisor, falta su respuesta
--   COMPLETADO            -> el supervisor respondió (decision = APROBADO / RECHAZADO)
--   EXCEPCION             -> se agotaron los reintentos o el paquete es inválido
CREATE TABLE IF NOT EXISTS rpa_cola (
    job_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id        UUID NOT NULL UNIQUE,
    status        TEXT NOT NULL DEFAULT 'PENDIENTE'
                  CHECK (status IN ('PENDIENTE', 'EN_PROCESO', 'ESPERANDO_APROBACION', 'COMPLETADO', 'EXCEPCION')),
    priority      INTEGER NOT NULL DEFAULT 5,
    attempts      INTEGER NOT NULL DEFAULT 0,
    max_attempts  INTEGER NOT NULL DEFAULT 3,
    locked_by     TEXT,
    locked_at     TIMESTAMPTZ,
    email_payload JSONB NOT NULL,
    decision      TEXT CHECK (decision IN ('APROBADO', 'RECHAZADO')),
    last_error    TEXT,
    details       JSONB,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    sent_at       TIMESTAMPTZ,
    finished_at   TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS rpa_cola_status_idx ON rpa_cola (status, priority, created_at);

-- ===== Migración desde MariaDB (XAMPP) =====
-- Registro único de transacciones vistas en TestFire. La clave es id_transaccion
-- (equivale a la "Key" de un ítem de cola en Blue Prism: "Is Item In Queue").
-- Si una corrida trae una transacción ya registrada:
--   * con los mismos datos  -> se cuenta como "ya registrada" (veces_vista + 1), no se duplica
--   * con datos distintos   -> NO se sobrescribe; se informa como conflicto en rpa_conciliacion
CREATE TABLE IF NOT EXISTS rpa_transacciones (
    id_transaccion   TEXT PRIMARY KEY,
    fecha_hora       TEXT NOT NULL,
    cuenta           TEXT NOT NULL,
    accion           TEXT NOT NULL,
    monto            TEXT NOT NULL,
    monto_num        NUMERIC(20, 2),
    primera_corrida  UUID NOT NULL,
    ultima_corrida   UUID NOT NULL,
    veces_vista      INTEGER NOT NULL DEFAULT 1,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Resultado de la conciliación de cada corrida contra el Excel maestro.
CREATE TABLE IF NOT EXISTS rpa_conciliacion (
    id              BIGSERIAL PRIMARY KEY,
    run_id          UUID NOT NULL,
    id_transaccion  TEXT NOT NULL,
    fecha_hora      TEXT,
    cuenta          TEXT,
    accion          TEXT,
    monto           TEXT,
    monto_maestro   NUMERIC(20, 2),
    diferencia      NUMERIC(20, 2),
    estado          TEXT NOT NULL CHECK (estado IN ('COINCIDE', 'DIFERENCIA', 'NO_EN_MAESTRO', 'NO_EN_TESTFIRE',
                                                    'DUPLICADO_WEB', 'DUPLICADO_MAESTRO', 'CONFLICTO_HISTORICO')),
    mensaje         TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (run_id, id_transaccion, estado)
);

-- Bitácora de pasos de cada corrida (reemplaza rpa_log_pasos de MariaDB).
CREATE TABLE IF NOT EXISTS rpa_log_pasos (
    id          BIGSERIAL PRIMARY KEY,
    run_id      UUID NOT NULL,
    paso        TEXT NOT NULL,
    estado      TEXT NOT NULL CHECK (estado IN ('OK', 'WARNING', 'ERROR')),
    mensaje     TEXT,
    usuario     TEXT,
    dispositivo TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (run_id, paso)
);

-- Bitácora de cada cambio de estado de la cola (auditoría).
CREATE TABLE IF NOT EXISTS rpa_cola_eventos (
    id         BIGSERIAL PRIMARY KEY,
    job_id     UUID NOT NULL,
    run_id     UUID NOT NULL,
    action     TEXT NOT NULL,
    worker_id  TEXT,
    message    TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ===== Compatibilidad con las tablas de MariaDB (caso2_rpa) =====
-- Quién ejecutó cada fila de conciliación (en MariaDB: ejecutado_por / dispositivo).
ALTER TABLE rpa_conciliacion ADD COLUMN IF NOT EXISTS usuario TEXT;
ALTER TABLE rpa_conciliacion ADD COLUMN IF NOT EXISTS dispositivo TEXT;

-- Vistas con el mismo nombre y las mismas columnas que tenían en MariaDB, para consultarlas igual desde Neon.
-- conciliacion_transacciones: un movimiento web por corrida (sin las filas NO_EN_TESTFIRE, que vienen del maestro).
CREATE OR REPLACE VIEW conciliacion_transacciones AS
SELECT DISTINCT ON (c.run_id, c.id_transaccion)
       c.id, c.id_transaccion, c.fecha_hora, c.cuenta, c.accion, c.monto,
       c.estado AS estado_conciliacion,
       COALESCE(c.usuario, r.usuario) AS ejecutado_por,
       COALESCE(c.dispositivo, r.dispositivo) AS maquina,
       c.created_at AS fecha_ejecucion,
       c.run_id AS corrida_id
  FROM rpa_conciliacion c
  LEFT JOIN rpa_corridas r ON r.run_id = c.run_id
 WHERE c.estado <> 'NO_EN_TESTFIRE'
 ORDER BY c.run_id, c.id_transaccion, c.id;

-- rpa_conciliacion_master: resultado completo del cruce contra el maestro.
CREATE OR REPLACE VIEW rpa_conciliacion_master AS
SELECT c.id, c.run_id AS corrida_id, c.id_transaccion, c.fecha_hora, c.cuenta, c.accion, c.monto,
       c.monto_maestro, c.diferencia, c.estado AS estado_conciliacion, c.mensaje,
       COALESCE(c.usuario, r.usuario) AS ejecutado_por,
       COALESCE(c.dispositivo, r.dispositivo) AS dispositivo,
       c.created_at AS fecha_ejecucion
  FROM rpa_conciliacion c
  LEFT JOIN rpa_corridas r ON r.run_id = c.run_id;

-- ===== Ubicación de los errores =====
-- Dónde falló cada paso: bot de Rocketbot, parte del paso y detalle técnico (excepción y línea).
ALTER TABLE rpa_log_pasos ADD COLUMN IF NOT EXISTS bot TEXT;
ALTER TABLE rpa_log_pasos ADD COLUMN IF NOT EXISTS ubicacion TEXT;
ALTER TABLE rpa_log_pasos ADD COLUMN IF NOT EXISTS detalle_tecnico TEXT;
