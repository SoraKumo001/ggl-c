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

export async function secretSet(opts: {
  name: string;
  value: string;
  project?: string;
  env?: string;
  profile?: string;
  dryRun?: boolean;
}) {
  const project = await resolveProject(opts.project, opts.env);
  const parent = opts.name.startsWith("projects/")
    ? opts.name
    : `projects/${project}/secrets/${opts.name}`;

  return executeApiCall({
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
    dryRun: opts.dryRun,
  });
}
