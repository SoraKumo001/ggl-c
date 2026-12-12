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
  estimate?: boolean;
  env?: string;
  profile?: string;
  impersonateServiceAccount?: string;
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
      ...(opts.estimate ? { dryRun: true } : {}),
    },
    env: opts.env,
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });

  if (opts.dryRun || !res || typeof res !== "object") return res;
  let bq = res as {
    totalRows?: string;
    totalBytesProcessed?: string;
    jobComplete?: boolean;
    pageToken?: string;
    jobReference?: { jobId?: string; location?: string };
    schema?: { fields?: BqField[] };
    rows?: BqRow[];
  };

  if (opts.estimate) {
    const bytes = Number(bq.totalBytesProcessed ?? 0);
    return {
      estimate: true,
      totalBytesProcessed: bytes,
      totalMiB: Number((bytes / (1024 * 1024)).toFixed(3)),
      totalGiB: Number((bytes / (1024 * 1024 * 1024)).toFixed(6)),
    };
  }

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
      impersonateServiceAccount: opts.impersonateServiceAccount,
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

export async function bigQueryDatasets(opts: {
  project?: string;
  env?: string;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  const config = await loadConfig(opts.env ?? process.env.GXC_ENV);
  const projectId = opts.project ?? config.project;
  if (!projectId) {
    throw new Error("Project ID is required. Pass --project <id> or set project in gxc.config.ts.");
  }
  return executeApiCall({
    service: "bigquery",
    segments: ["datasets", "list"],
    flags: { projectId },
    env: opts.env,
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });
}

export async function bigQueryTables(opts: {
  dataset: string;
  project?: string;
  env?: string;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  const config = await loadConfig(opts.env ?? process.env.GXC_ENV);
  const projectId = opts.project ?? config.project;
  if (!projectId) {
    throw new Error("Project ID is required. Pass --project <id> or set project in gxc.config.ts.");
  }
  return executeApiCall({
    service: "bigquery",
    segments: ["tables", "list"],
    flags: { projectId, datasetId: opts.dataset },
    env: opts.env,
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });
}

export async function bigQuerySchema(opts: {
  datasetTable: string;
  project?: string;
  env?: string;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  const config = await loadConfig(opts.env ?? process.env.GXC_ENV);
  const projectId = opts.project ?? config.project;
  if (!projectId) {
    throw new Error("Project ID is required. Pass --project <id> or set project in gxc.config.ts.");
  }
  const parts = opts.datasetTable.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Expected <dataset>.<table>, got "${opts.datasetTable}"`);
  }
  const [datasetId, tableId] = parts;
  const res = await executeApiCall({
    service: "bigquery",
    segments: ["tables", "get"],
    flags: { projectId, datasetId, tableId },
    env: opts.env,
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });
  if (opts.dryRun || !res || typeof res !== "object") return res;
  const tbl = res as {
    id?: string;
    type?: string;
    numRows?: string;
    numBytes?: string;
    schema?: { fields?: Array<Record<string, unknown>> };
  };
  return {
    id: tbl.id,
    type: tbl.type,
    numRows: tbl.numRows ? Number(tbl.numRows) : undefined,
    numBytes: tbl.numBytes ? Number(tbl.numBytes) : undefined,
    fields: tbl.schema?.fields ?? [],
  };
}
