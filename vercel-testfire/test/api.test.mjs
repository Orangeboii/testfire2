// Pruebas de la API con Postgres en memoria (PGlite).  Ejecutar: npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, createHash } from "node:crypto";

process.env.DATABASE_URL = "pglite:memory";
process.env.RPA_API_SECRET = "secreto-de-prueba-123456";
const { default: corridas } = await import("../api/rpa/corridas.js");
const { default: queue } = await import("../api/rpa/queue.js");
const { default: conciliacion } = await import("../api/rpa/conciliacion.js");
const { default: tablas } = await import("../api/rpa/tablas.js");

let server, base;
before(async () => {
  server = http.createServer((req, res) => {
    const ruta = new URL(req.url, "http://x").pathname;
    return ({ "/api/rpa/queue": queue, "/api/rpa/conciliacion": conciliacion, "/api/rpa/tablas": tablas }[ruta] || corridas)(req, res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const call = async (path, body, token = process.env.RPA_API_SECRET) => {
  const r = await fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  return { status: r.status, data: await r.json() };
};

const paquete = (runId) => {
  const contenido = Buffer.from("xlsx de prueba");
  return {
    schema: "rpa-email-v1", run_id: runId, recipient: "supervisor@example.com",
    subject: "[RPA][APROBACION] Corrida Rocketbot " + runId, body_text: "Estado general: OK",
    attachment: { filename: "transacciones.xlsx", content_base64: contenido.toString("base64"),
                  sha256: createHash("sha256").update(contenido).digest("hex"), size_bytes: contenido.length },
  };
};

test("rechaza peticiones sin token válido", async () => {
  assert.equal((await call("/api/rpa/corridas", null, "malo")).status, 401);
});

test("guarda una corrida y la lista", async () => {
  const runId = randomUUID();
  const r = await call("/api/rpa/corridas", { run_id: runId, status: "OK", web_rows: 3, api_rows: 2 });
  assert.equal(r.status, 201);
  assert.equal(r.data.saved, true);
  const lista = await call("/api/rpa/corridas");
  assert.ok(lista.data.corridas.some((c) => c.run_id === runId));
});

test("flujo completo de la cola: encolar, tomar, enviar, aprobar", async () => {
  const runId = randomUUID();
  const e1 = await call("/api/rpa/queue", { action: "enqueue", run_id: runId, email_payload: paquete(runId) });
  assert.equal(e1.status, 201);
  const e2 = await call("/api/rpa/queue", { action: "enqueue", run_id: runId, email_payload: paquete(runId) });
  assert.equal(e2.data.duplicate, true, "encolar dos veces la misma corrida no duplica el ítem");

  const c = await call("/api/rpa/queue", { action: "claim", worker_id: "pc-verificador-01" });
  assert.equal(c.data.job.run_id, runId);
  const vacia = await call("/api/rpa/queue", { action: "claim", worker_id: "pc-verificador-02" });
  assert.equal(vacia.data.job, null, "un ítem bloqueado no lo toma otro verificador");

  const ajeno = await call("/api/rpa/queue", { action: "sent", worker_id: "pc-verificador-02", job_id: c.data.job.job_id });
  assert.equal(ajeno.status, 409);
  await call("/api/rpa/queue", { action: "sent", worker_id: "pc-verificador-01", job_id: c.data.job.job_id });
  const espera = await call("/api/rpa/queue", { action: "awaiting", worker_id: "pc-verificador-01" });
  assert.equal(espera.data.jobs.length, 1);

  const fin = await call("/api/rpa/queue", { action: "complete", worker_id: "pc-verificador-01", job_id: c.data.job.job_id, decision: "APROBADO" });
  assert.equal(fin.data.status, "COMPLETADO");
  const estado = await call("/api/rpa/queue?run_id=" + runId);
  assert.deepEqual(estado.data.eventos.map((e) => e.action), ["enqueue", "claim", "sent", "complete"]);
});

test("los reintentos terminan en EXCEPCION al agotar max_attempts", async () => {
  const runId = randomUUID();
  await call("/api/rpa/queue", { action: "enqueue", run_id: runId, email_payload: paquete(runId) });
  let ultimo;
  for (let i = 0; i < 3; i++) {
    const c = await call("/api/rpa/queue", { action: "claim", worker_id: "pc-verificador-01" });
    ultimo = await call("/api/rpa/queue", { action: "retry", worker_id: "pc-verificador-01", job_id: c.data.job.job_id, error: "SMTP caído" });
  }
  assert.equal(ultimo.data.status, "EXCEPCION");
});

test("valida el paquete del correo", async () => {
  const runId = randomUUID();
  const r = await call("/api/rpa/queue", { action: "enqueue", run_id: runId, email_payload: { ...paquete(runId), run_id: randomUUID() } });
  assert.equal(r.status, 400);
});

test("conciliación en Neon: duplicados entre corridas no se vuelven a insertar", async () => {
  const mov = (id, monto) => ({ id_transaccion: id, fecha_hora: "2026-11-24 17:22", cuenta: "800002", accion: "Deposit", monto });
  const run1 = randomUUID();
  const r1 = await call("/api/rpa/conciliacion", {
    run_id: run1, movimientos: [mov("9001", "$1.00"), mov("9002", "$2.00"), mov("9001", "$1.00")],
    conciliacion: [{ id_transaccion: "9001", estado: "COINCIDE", monto: "$1.00", monto_maestro: "1.00", diferencia: "0" }],
    pasos: [{ paso: "Conciliacion", estado: "OK", mensaje: "ok" }],
  });
  assert.equal(r1.status, 201);
  assert.deepEqual(r1.data.transacciones, { recibidas: 2, nuevas: 2, ya_registradas: 0, conflictos: 0 });

  // Reenviar la misma corrida es idempotente.
  const r1b = await call("/api/rpa/conciliacion", { run_id: run1, movimientos: [mov("9001", "$1.00")],
    conciliacion: [{ id_transaccion: "9001", estado: "COINCIDE" }], pasos: [{ paso: "Conciliacion", estado: "OK" }] });
  assert.equal(r1b.data.transacciones.ya_registradas, 1);

  // Otra corrida: 9001 igual (ya registrada), 9002 con otro monto (conflicto), 9003 nueva.
  const run2 = randomUUID();
  const r2 = await call("/api/rpa/conciliacion", { run_id: run2, movimientos: [mov("9001", "$1.00"), mov("9002", "$999.00"), mov("9003", "$3.00")] });
  assert.deepEqual(r2.data.transacciones, { recibidas: 3, nuevas: 1, ya_registradas: 1, conflictos: 1 });
  assert.deepEqual(r2.data.conflictos, ["9002"]);
  const detalle = await call("/api/rpa/conciliacion?run_id=" + run2);
  assert.equal(detalle.data.alertas[0].estado, "CONFLICTO_HISTORICO");
});

test("las 4 tablas de MariaDB se leen desde Neon con sus mismas columnas", async () => {
  const run = randomUUID();
  await call("/api/rpa/corridas", { run_id: run, status: "WARNING", user: "ana", device: "PC-1", web_rows: 2, api_rows: 1 });
  await call("/api/rpa/conciliacion", {
    run_id: run, user: "ana", device: "PC-1",
    movimientos: [{ id_transaccion: "7001", fecha_hora: "2026-12-03 10:00", cuenta: "800002", accion: "Deposit", monto: "$5.00" }],
    conciliacion: [
      { id_transaccion: "7001", fecha_hora: "2026-12-03 10:00", cuenta: "800002", accion: "Deposit", monto: "$5.00",
        monto_maestro: "4.00", diferencia: "1.00", estado: "DIFERENCIA", mensaje: "Diferencia en: monto" },
      { id_transaccion: "7999", estado: "NO_EN_TESTFIRE", monto_maestro: "9.00", mensaje: "ID maestro ausente en TestFire" },
    ],
    pasos: [{ paso: "Conciliacion", estado: "WARNING", mensaje: "diferencias 1" }],
  });
  const esperado = {
    rpa_corridas: ["corrida_id", "usuario_windows", "dispositivo", "inicio", "termino", "estado", "filas_extraidas"],
    conciliacion_transacciones: ["corrida_id", "id_transaccion", "fecha_hora", "cuenta", "accion", "monto", "estado_conciliacion", "ejecutado_por", "maquina", "fecha_ejecucion"],
    rpa_conciliacion_master: ["id", "corrida_id", "id_transaccion", "fecha_hora", "cuenta", "accion", "monto", "monto_maestro", "diferencia", "estado_conciliacion", "mensaje", "ejecutado_por", "dispositivo", "fecha_ejecucion"],
    rpa_log_pasos: ["log_id", "corrida_id", "paso", "dispositivo", "usuario_windows", "fecha_hora", "estado", "mensaje"],
  };
  for (const [tabla, columnas] of Object.entries(esperado)) {
    const r = await call(`/api/rpa/tablas?tabla=${tabla}&run_id=${run}`);
    assert.equal(r.status, 200, tabla);
    assert.deepEqual(r.data.columnas, columnas);
    assert.ok(r.data.filas.length >= 1, tabla + " sin filas");
    assert.deepEqual(Object.keys(r.data.filas[0]).sort(), [...columnas].sort(), tabla);
  }
  const ct = (await call(`/api/rpa/tablas?tabla=conciliacion_transacciones&run_id=${run}`)).data.filas;
  assert.equal(ct.length, 1);                       // NO_EN_TESTFIRE no es un movimiento web
  assert.equal(ct[0].maquina, "PC-1");
  const m = (await call(`/api/rpa/tablas?tabla=rpa_conciliacion_master&run_id=${run}`)).data.filas;
  assert.equal(m.length, 2);
  assert.equal(m.find((f) => f.id_transaccion === "7001").ejecutado_por, "ana");
  assert.equal((await call("/api/rpa/tablas?tabla=usuarios")).status, 400);  // solo tablas permitidas
});

test("los errores guardan dónde ocurrieron y se listan aparte", async () => {
  const run = randomUUID();
  await call("/api/rpa/conciliacion", { run_id: run, user: "ana", device: "PC-1", pasos: [
    { paso: "Conciliacion", estado: "OK", mensaje: "sin alertas" },
    { paso: "API login y transacciones", estado: "ERROR", mensaje: "Falló la integración",
      bot: "EP2_TestFire - Subproceso API", ubicacion: "Integración de la hoja Datos API",
      detalle_tecnico: "NameError: name 'origen' is not defined · línea 375 del script del paso" },
  ] });
  const r = await call(`/api/rpa/tablas?tabla=errores&run_id=${run}`);
  assert.equal(r.status, 200);
  assert.equal(r.data.filas.length, 1);   // solo el paso con ERROR
  assert.equal(r.data.filas[0].bot, "EP2_TestFire - Subproceso API");
  assert.match(r.data.filas[0].detalle_tecnico, /línea 375/);
});
