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
    dryRun: opts.dryRun,
  });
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
    dryRun: opts.dryRun,
  });
}
