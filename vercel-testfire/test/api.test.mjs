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

let server, base;
before(async () => {
  server = http.createServer((req, res) => {
    const ruta = new URL(req.url, "http://x").pathname;
    return ({ "/api/rpa/queue": queue, "/api/rpa/conciliacion": conciliacion }[ruta] || corridas)(req, res);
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
