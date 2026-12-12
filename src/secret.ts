import { loadConfig } from "./config.js";
import { executeApiCall } from "./executor.js";

async function resolveProject(explicit?: string, env?: string): Promise<string> {
  const config = await loadConfig(env ?? process.env.GXC_ENV);
  const project = explicit ?? config.project;
  if (!project) {
    throw new Error("Project ID is required. Pass --project <id> or set project in gxc.config.ts.");
  }
  return project;
}

export function decodeSecretPayload(base64Data: string): string {
  return Buffer.from(base64Data, "base64").toString("utf8");
}

export function encodeSecretPayload(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

export async function secretGet(opts: {
  name: string;
  version?: string;
  project?: string;
  env?: string;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  const project = await resolveProject(opts.project, opts.env);
  const version = opts.version ?? "latest";
  const fullName = opts.name.startsWith("projects/")
    ? opts.name
    : `projects/${project}/secrets/${opts.name}/versions/${version}`;

  const res = await executeApiCall({
    service: "secretmanager",
    segments: ["projects", "secrets", "versions", "access"],
    flags: { name: fullName },
    env: opts.env,
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });

  if (opts.dryRun || !res || typeof res !== "object") return res;
  const payload = (res as { name?: string; payload?: { data?: string } }).payload;
  const decoded = payload?.data ? decodeSecretPayload(payload.data) : "";
  return {
    name: (res as { name?: string }).name ?? fullName,
    value: decoded,
  };
}

export async function secretList(opts: {
  project?: string;
  env?: string;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  const project = await resolveProject(opts.project, opts.env);
  return executeApiCall({
    service: "secretmanager",
    segments: ["projects", "secrets", "list"],
    flags: { parent: `projects/${project}` },
    env: opts.env,
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });
}

export async function secretVersions(opts: {
  name: string;
  project?: string;
  env?: string;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  const project = await resolveProject(opts.project, opts.env);
  const parent = opts.name.startsWith("projects/")
    ? opts.name
    : `projects/${project}/secrets/${opts.name}`;
  return executeApiCall({
    service: "secretmanager",
    segments: ["projects", "secrets", "versions", "list"],
    flags: { parent },
    env: opts.env,
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });
}

export async function secretDelete(opts: {
  name: string;
  project?: string;
  env?: string;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  const project = await resolveProject(opts.project, opts.env);
  const fullName = opts.name.startsWith("projects/")
    ? opts.name
    : `projects/${project}/secrets/${opts.name}`;
  return executeApiCall({
    service: "secretmanager",
    segments: ["projects", "secrets", "delete"],
    flags: { name: fullName },
    env: opts.env,
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });
}

export async function secretSet(opts: {
  name: string;
  value: string;
  project?: string;
  env?: string;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  const project = await resolveProject(opts.project, opts.env);
  const parent = opts.name.startsWith("projects/")
    ? opts.name
    : `projects/${project}/secrets/${opts.name}`;

  const addVersionOpts = {
    service: "secretmanager",
    segments: ["projects", "secrets", "addVersion"],
    flags: { parent },
    body: {
      payload: {
        data: encodeSecretPayload(opts.value),
      },
    },
    env: opts.env,
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  };

  try {
    return await executeApiCall(addVersionOpts);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isNotFound = msg.includes('"status":404');
    if (!isNotFound || opts.dryRun) throw err;

    const secretId = parent.split("/").pop() ?? opts.name;
    const projectParent = parent.replace(/\/secrets\/[^/]+$/, "");
    await executeApiCall({
      service: "secretmanager",
      segments: ["projects", "secrets", "create"],
      flags: { parent: projectParent, secretId },
      body: { replication: { automatic: {} } },
      env: opts.env,
      profile: opts.profile,
      impersonateServiceAccount: opts.impersonateServiceAccount,
    });
    return executeApiCall(addVersionOpts);
  }
}
