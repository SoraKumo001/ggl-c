import { loadConfig } from "./config.js";
import { executeApiCall } from "./executor.js";

export type FirestoreValue = Record<string, unknown>;

export function toFirestoreValue(val: unknown): FirestoreValue {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === "boolean") return { booleanValue: val };
  if (typeof val === "number") {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === "string") return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map((item) => toFirestoreValue(item)) } };
  }
  if (typeof val === "object") {
    return { mapValue: { fields: toFirestoreFields(val as Record<string, unknown>) } };
  }
  return { stringValue: String(val) };
}

export function toFirestoreFields(obj: Record<string, unknown>): Record<string, FirestoreValue> {
  const fields: Record<string, FirestoreValue> = {};
  for (const [k, v] of Object.entries(obj)) {
    fields[k] = toFirestoreValue(v);
  }
  return fields;
}

export function fromFirestoreValue(v: FirestoreValue): unknown {
  if ("nullValue" in v) return null;
  if ("booleanValue" in v) return Boolean(v.booleanValue);
  if ("integerValue" in v) {
    const raw = String(v.integerValue);
    const num = Number(raw);
    return Number.isSafeInteger(num) && String(num) === raw ? num : raw;
  }
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("stringValue" in v) return String(v.stringValue);
  if ("timestampValue" in v) return String(v.timestampValue);
  if ("arrayValue" in v) {
    const arr = (v.arrayValue as { values?: FirestoreValue[] })?.values ?? [];
    return arr.map((item) => fromFirestoreValue(item));
  }
  if ("mapValue" in v) {
    const fields = (v.mapValue as { fields?: Record<string, FirestoreValue> })?.fields ?? {};
    return fromFirestoreFields(fields);
  }
  return v;
}

export function fromFirestoreFields(
  fields: Record<string, FirestoreValue>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    out[k] = fromFirestoreValue(v);
  }
  return out;
}

async function resolveProject(explicit?: string, env?: string): Promise<string> {
  const config = await loadConfig(env ?? process.env.GXC_ENV);
  const project = explicit ?? config.project;
  if (!project) {
    throw new Error("Project ID is required. Pass --project <id> or set project in gxc.config.ts.");
  }
  return project;
}

export async function firestoreGet(opts: {
  docPath: string;
  project?: string;
  database?: string;
  env?: string;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  const project = await resolveProject(opts.project, opts.env);
  const db = opts.database ?? "(default)";
  const cleanDoc = opts.docPath.replace(/^\/+/, "");
  const name = `projects/${project}/databases/${db}/documents/${cleanDoc}`;

  const res = await executeApiCall({
    service: "firestore",
    segments: ["projects", "databases", "documents", "get"],
    flags: { name },
    env: opts.env,
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });

  if (opts.dryRun || !res || typeof res !== "object") return res;
  const doc = res as {
    name?: string;
    fields?: Record<string, FirestoreValue>;
    createTime?: string;
    updateTime?: string;
  };
  return {
    name: doc.name,
    data: doc.fields ? fromFirestoreFields(doc.fields) : {},
    createTime: doc.createTime,
    updateTime: doc.updateTime,
  };
}

export async function firestoreSet(opts: {
  docPath: string;
  data: Record<string, unknown>;
  project?: string;
  database?: string;
  env?: string;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  const project = await resolveProject(opts.project, opts.env);
  const db = opts.database ?? "(default)";
  const cleanDoc = opts.docPath.replace(/^\/+/, "");
  const name = `projects/${project}/databases/${db}/documents/${cleanDoc}`;

  return executeApiCall({
    service: "firestore",
    segments: ["projects", "databases", "documents", "patch"],
    flags: { name },
    body: { fields: toFirestoreFields(opts.data) },
    env: opts.env,
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });
}

export async function firestoreDelete(opts: {
  docPath: string;
  project?: string;
  database?: string;
  env?: string;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  const project = await resolveProject(opts.project, opts.env);
  const db = opts.database ?? "(default)";
  const cleanDoc = opts.docPath.replace(/^\/+/, "");
  const name = `projects/${project}/databases/${db}/documents/${cleanDoc}`;

  return executeApiCall({
    service: "firestore",
    segments: ["projects", "databases", "documents", "delete"],
    flags: { name },
    env: opts.env,
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });
}

export async function firestoreList(opts: {
  collectionPath: string;
  pageSize?: number;
  project?: string;
  database?: string;
  env?: string;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  const project = await resolveProject(opts.project, opts.env);
  const db = opts.database ?? "(default)";
  const cleanCol = opts.collectionPath.replace(/^\/+|\/+$/g, "");
  const parts = cleanCol.split("/");
  const collectionId = parts.pop() ?? cleanCol;
  const parentSuffix = parts.length > 0 ? `/${parts.join("/")}` : "";
  const parent = `projects/${project}/databases/${db}/documents${parentSuffix}`;

  const res = await executeApiCall({
    service: "firestore",
    segments: ["projects", "databases", "documents", "list"],
    flags: {
      parent,
      collectionId,
      ...(opts.pageSize ? { pageSize: String(opts.pageSize) } : {}),
    },
    env: opts.env,
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });

  if (opts.dryRun || !res || typeof res !== "object") return res;
  const docs = (
    res as {
      documents?: Array<{
        name?: string;
        fields?: Record<string, FirestoreValue>;
        createTime?: string;
        updateTime?: string;
      }>;
      nextPageToken?: string;
    }
  ).documents;
  return {
    documents: (docs ?? []).map((doc) => ({
      name: doc.name,
      data: doc.fields ? fromFirestoreFields(doc.fields) : {},
      createTime: doc.createTime,
      updateTime: doc.updateTime,
    })),
    ...((res as { nextPageToken?: string }).nextPageToken
      ? { nextPageToken: (res as { nextPageToken?: string }).nextPageToken }
      : {}),
  };
}

function parseFilterLiteral(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

const FIRESTORE_OP_MAP: Array<[string, string]> = [
  ["==", "EQUAL"],
  ["!=", "NOT_EQUAL"],
  [">=", "GREATER_THAN_OR_EQUAL"],
  ["<=", "LESS_THAN_OR_EQUAL"],
  [">", "GREATER_THAN"],
  ["<", "LESS_THAN"],
];

export function buildStructuredQuery(opts: {
  collectionId: string;
  where?: string[];
  orderBy?: string;
  limit?: number;
}): Record<string, unknown> {
  const query: Record<string, unknown> = {
    from: [{ collectionId: opts.collectionId }],
  };

  if (opts.where && opts.where.length > 0) {
    const filters = opts.where.map((expr) => {
      for (const [op, fsOp] of FIRESTORE_OP_MAP) {
        const idx = expr.indexOf(op);
        if (idx !== -1) {
          const fieldPath = expr.slice(0, idx).trim();
          const valRaw = expr.slice(idx + op.length);
          return {
            fieldFilter: {
              field: { fieldPath },
              op: fsOp,
              value: toFirestoreValue(parseFilterLiteral(valRaw)),
            },
          };
        }
      }
      throw new Error(
        `Invalid --where expression "${expr}". Use format: field==value, field!=value, field>10, etc.`,
      );
    });
    query.where = filters.length === 1 ? filters[0] : { compositeFilter: { op: "AND", filters } };
  }

  if (opts.orderBy) {
    const [fieldPath, dir] = opts.orderBy.split(":");
    query.orderBy = [
      {
        field: { fieldPath: fieldPath.trim() },
        direction: dir?.toLowerCase() === "desc" ? "DESCENDING" : "ASCENDING",
      },
    ];
  }

  if (opts.limit !== undefined) {
    query.limit = opts.limit;
  }

  return query;
}

export async function firestoreQuery(opts: {
  collectionPath: string;
  where?: string[];
  orderBy?: string;
  limit?: number;
  project?: string;
  database?: string;
  env?: string;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  const project = await resolveProject(opts.project, opts.env);
  const db = opts.database ?? "(default)";
  const cleanCol = opts.collectionPath.replace(/^\/+|\/+$/g, "");
  const parts = cleanCol.split("/");
  const collectionId = parts.pop() ?? cleanCol;
  const parentSuffix = parts.length > 0 ? `/${parts.join("/")}` : "";
  const parent = `projects/${project}/databases/${db}/documents${parentSuffix}`;

  const structuredQuery = buildStructuredQuery({
    collectionId,
    where: opts.where,
    orderBy: opts.orderBy,
    limit: opts.limit,
  });

  const res = await executeApiCall({
    service: "firestore",
    segments: ["projects", "databases", "documents", "runQuery"],
    flags: { parent },
    body: { structuredQuery },
    env: opts.env,
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });

  if (opts.dryRun || !Array.isArray(res)) return res;
  const results: Array<Record<string, unknown>> = [];
  for (const row of res as Array<{
    document?: {
      name?: string;
      fields?: Record<string, FirestoreValue>;
      createTime?: string;
      updateTime?: string;
    };
  }>) {
    if (!row.document) continue;
    results.push({
      name: row.document.name,
      data: row.document.fields ? fromFirestoreFields(row.document.fields) : {},
      createTime: row.document.createTime,
      updateTime: row.document.updateTime,
    });
  }
  return results;
}

export async function fcmSend(opts: {
  token?: string;
  topic?: string;
  title: string;
  body: string;
  data?: Record<string, string>;
  project?: string;
  env?: string;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  if (!opts.token && !opts.topic) {
    throw new Error("Either --token or --topic is required for FCM send.");
  }
  const project = await resolveProject(opts.project, opts.env);
  const message: Record<string, unknown> = {
    ...(opts.token ? { token: opts.token } : { topic: opts.topic }),
    notification: { title: opts.title, body: opts.body },
    ...(opts.data ? { data: opts.data } : {}),
  };

  return executeApiCall({
    service: "fcm",
    segments: ["projects", "messages", "send"],
    flags: { parent: `projects/${project}` },
    body: { message },
    env: opts.env,
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });
}
