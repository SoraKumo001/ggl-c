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
      } else if (field.type === "INTEGER" || field.type === "INT64") {
        const num = Number(raw);
        obj[field.name] =
          Number.isSafeInteger(num) && String(num) === String(raw) ? num : String(raw);
      } else if (field.type === "FLOAT" || field.type === "FLOAT64") {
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
  let bq = res as {
    totalRows?: string;
    jobComplete?: boolean;
    pageToken?: string;
    jobReference?: { jobId?: string; location?: string };
    schema?: { fields?: BqField[] };
    rows?: BqRow[];
  };

  const allRows: BqRow[] = [...(bq.rows ?? [])];
  let schema = bq.schema;
  const jobId = bq.jobReference?.jobId;
  const jobLocation = bq.jobReference?.location ?? opts.location;

  while (jobId && (!bq.jobComplete || bq.pageToken)) {
    if (opts.maxResults && allRows.length >= opts.maxResults) break;
    const nextRes = (await executeApiCall({
      service: "bigquery",
      segments: ["jobs", "getQueryResults"],
      flags: {
        projectId,
        jobId,
        ...(jobLocation ? { location: jobLocation } : {}),
        ...(bq.pageToken ? { pageToken: bq.pageToken } : {}),
        ...(opts.maxResults ? { maxResults: String(opts.maxResults - allRows.length) } : {}),
      },
      env: opts.env,
      profile: opts.profile,
    })) as typeof bq;
    bq = nextRes;
    if (nextRes.schema) schema = nextRes.schema;
    if (nextRes.rows) allRows.push(...nextRes.rows);
    if (!nextRes.jobComplete && !nextRes.pageToken) {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  return {
    jobComplete: bq.jobComplete,
    totalRows: bq.totalRows ? Number(bq.totalRows) : allRows.length,
    rows: flattenBigQueryRows({ schema, rows: allRows }),
  };
}
