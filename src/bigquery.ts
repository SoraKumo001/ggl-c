import { loadConfig } from "./config.js";
import { executeApiCall } from "./executor.js";

interface BqField {
  name: string;
  type?: string;
}

interface BqRow {
  f?: Array<{ v: unknown }>;
}

export function flattenBigQueryRows(response: {
  schema?: { fields?: BqField[] };
  rows?: BqRow[];
}): Array<Record<string, unknown>> {
  const fields = response.schema?.fields ?? [];
  const rows = response.rows ?? [];
  return rows.map((row) => {
    const cells = row.f ?? [];
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i];
      const raw = cells[i]?.v ?? null;
      if (raw === null) {
        obj[field.name] = null;
      } else if (
        field.type === "INTEGER" ||
        field.type === "INT64" ||
        field.type === "FLOAT" ||
        field.type === "FLOAT64"
      ) {
        obj[field.name] = Number(raw);
      } else if (field.type === "BOOLEAN" || field.type === "BOOL") {
        obj[field.name] = raw === true || raw === "true";
      } else {
        obj[field.name] = raw;
      }
    }
    return obj;
  });
}

export async function bigQueryQuery(opts: {
  sql: string;
  project?: string;
  location?: string;
  maxResults?: number;
  env?: string;
  profile?: string;
  dryRun?: boolean;
}) {
  const config = await loadConfig(opts.env ?? process.env.GXC_ENV);
  const projectId = opts.project ?? config.project;
  if (!projectId) {
    throw new Error("Project ID is required. Pass --project <id> or set project in gxc.config.ts.");
  }

  const res = await executeApiCall({
    service: "bigquery",
    segments: ["jobs", "query"],
    flags: { projectId },
    body: {
      query: opts.sql,
      useLegacySql: false,
      ...(opts.location ? { location: opts.location } : {}),
      ...(opts.maxResults ? { maxResults: opts.maxResults } : {}),
    },
    env: opts.env,
    profile: opts.profile,
    dryRun: opts.dryRun,
  });

  if (opts.dryRun || !res || typeof res !== "object") return res;
  const bq = res as {
    totalRows?: string;
    jobComplete?: boolean;
    schema?: { fields?: BqField[] };
    rows?: BqRow[];
  };
  return {
    jobComplete: bq.jobComplete,
    totalRows: bq.totalRows ? Number(bq.totalRows) : 0,
    rows: flattenBigQueryRows(bq),
  };
}
