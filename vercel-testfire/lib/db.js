// Acceso a la base de datos.
// - En Vercel usa Neon (variable DATABASE_URL que crea la integración Neon).
// - En pruebas locales usa PGlite (Postgres en memoria) si DATABASE_URL = "pglite:memory".
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const schemaPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "db", "schema.sql");

let clientPromise = null;
let schemaReady = null;

async function createClient() {
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!url) {
    throw new Error("Falta DATABASE_URL: conecta Neon al proyecto en Vercel (Storage > Neon).");
  }
  if (url.startsWith("pglite:")) {
    const { PGlite } = await import("@electric-sql/pglite");
    const db = new PGlite();
    return {
      query: async (text, params = []) => (await db.query(text, params)).rows,
      exec: async (text) => db.exec(text),
    };
  }
  const { neon } = await import("@neondatabase/serverless");
  const sql = neon(url);
  return {
    query: (text, params = []) => sql.query(text, params),
    // El driver HTTP de Neon ejecuta una sentencia por llamada.
    exec: async (text) => {
      for (const statement of text.split(/;\s*$/m).map((s) => s.trim()).filter(Boolean)) {
        await sql.query(statement);
      }
    },
  };
}

export async function db() {
  clientPromise ??= createClient();
  const client = await clientPromise;
  schemaReady ??= client.exec(readFileSync(schemaPath, "utf8")).catch((error) => {
    schemaReady = null;
    throw error;
  });
  await schemaReady;
  return client;
}
