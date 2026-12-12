import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { flattenMethods, getServiceDoc, parseServiceSpec } from "./discovery.js";

const DB_DIR = join(homedir(), ".cache", "gxc");
const DB_PATH = join(DB_DIR, "index.sqlite");

export const DEFAULT_GCP_SERVICES = [
  "run",
  "compute",
  "storage",
  "iam",
  "iam@v1",
  "secretmanager",
  "artifactregistry",
  "cloudbuild",
  "pubsub",
  "cloudfunctions",
  "sqladmin",
  "cloudresourcemanager",
  "serviceusage",
  "logging",
];

export const DEFAULT_WORKSPACE_SERVICES = [
  "gmail",
  "drive",
  "calendar",
  "sheets",
  "docs",
  "slides",
  "tasks",
  "people",
  "forms",
];

export const DEFAULT_FIREBASE_SERVICES = [
  "firebase",
  "firestore",
  "firebasehosting",
  "firebaseapphosting",
  "fcm",
  "firebasedatabase",
  "firebaserules",
  "firebasestorage",
  "firebasedataconnect",
  "firebaseappcheck",
  "firebaseappdistribution",
  "firebasecrashlytics",
  "identitytoolkit",
];

async function openDb(): Promise<DatabaseSync> {
  await mkdir(DB_DIR, { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS commands_fts USING fts5(
      service,
      command,
      method_id,
      http_method,
      description,
      params,
      tokenize = 'unicode61'
    );
  `);
  return db;
}

export async function indexServices(services: string[]) {
  const db = await openDb();
  const del = db.prepare("DELETE FROM commands_fts WHERE service = ?");
  const ins = db.prepare(
    "INSERT INTO commands_fts (service, command, method_id, http_method, description, params) VALUES (?, ?, ?, ?, ?, ?)",
  );

  const summary: Array<{ service: string; count: number; error?: string }> = [];

  for (const svc of services) {
    try {
      const { label } = parseServiceSpec(svc);
      const doc = await getServiceDoc(svc);
      const methods = flattenMethods(doc, label);
      db.exec("BEGIN");
      del.run(label);
      for (const m of methods) {
        ins.run(m.service, m.command, m.methodId, m.httpMethod, m.description, m.params);
      }
      db.exec("COMMIT");
      summary.push({ service: label, count: methods.length });
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      summary.push({
        service: svc,
        count: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  db.close();
  return summary;
}

function toFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/"/g, ""))
    .filter(Boolean);
  return tokens.map((t) => `"${t}"*`).join(" ");
}

export async function searchCommands(
  query: string,
  opts: { service?: string; limit?: number } = {},
) {
  const db = await openDb();
  const row = db.prepare("SELECT COUNT(*) as c FROM commands_fts").get() as { c: number };
  db.close();

  if (row.c === 0) {
    process.stderr.write("Building initial index for core Google Cloud services...\n");
    await indexServices(DEFAULT_GCP_SERVICES);
  }

  const db2 = await openDb();
  const ftsQuery = toFtsQuery(query);
  if (!ftsQuery) {
    db2.close();
    return [];
  }
  const limit = opts.limit ?? 10;

  const sql = opts.service
    ? `SELECT service, command, http_method, description
       FROM commands_fts
       WHERE commands_fts MATCH ? AND service = ?
       ORDER BY bm25(commands_fts)
       LIMIT ?`
    : `SELECT service, command, http_method, description
       FROM commands_fts
       WHERE commands_fts MATCH ?
       ORDER BY bm25(commands_fts)
       LIMIT ?`;

  const rows = opts.service
    ? db2.prepare(sql).all(ftsQuery, opts.service, limit)
    : db2.prepare(sql).all(ftsQuery, limit);

  db2.close();
  return rows;
}
