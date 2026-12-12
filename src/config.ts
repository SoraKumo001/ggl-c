import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { DiscoveryMethod } from "./discovery.js";

export interface GxcEnvConfig {
  project?: string;
  quotaProject?: string;
  location?: string;
  zone?: string;
}

export interface GxcConfig extends GxcEnvConfig {
  env?: Record<string, GxcEnvConfig>;
}

export function defineConfig(config: GxcConfig): GxcConfig {
  return config;
}

export async function loadConfig(envName?: string): Promise<GxcEnvConfig> {
  const cwd = process.cwd();
  const candidates = ["gxc.config.ts", "gxc.config.mjs", "gxc.config.json"];
  let raw: GxcConfig = {};

  for (const file of candidates) {
    const fullPath = join(cwd, file);
    try {
      await access(fullPath);
      if (file.endsWith(".json")) {
        raw = JSON.parse(await readFile(fullPath, "utf8")) as GxcConfig;
      } else {
        const mod = (await import(pathToFileURL(fullPath).href)) as { default?: GxcConfig };
        raw = mod.default ?? {};
      }
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`Warning: failed to load ${file}: ${msg}\n`);
      }
    }
  }

  const envOverride = envName ? raw.env?.[envName] : undefined;
  const project = envOverride?.project ?? raw.project ?? process.env.GOOGLE_CLOUD_PROJECT;
  return {
    project,
    quotaProject:
      envOverride?.quotaProject ??
      raw.quotaProject ??
      process.env.GOOGLE_CLOUD_QUOTA_PROJECT ??
      project,
    location: envOverride?.location ?? raw.location ?? process.env.GOOGLE_CLOUD_LOCATION,
    zone: envOverride?.zone ?? raw.zone ?? process.env.GOOGLE_CLOUD_ZONE,
  };
}

export function applyDefaultParams(
  method: DiscoveryMethod,
  flags: Record<string, string>,
  config: GxcEnvConfig,
): Record<string, string> {
  const merged = { ...flags };
  const params = method.parameters ?? {};

  if ("project" in params && !merged.project && config.project) {
    merged.project = config.project;
  }
  if ("projectId" in params && !merged.projectId && config.project) {
    merged.projectId = config.project;
  }
  if ("location" in params && !merged.location && config.location) {
    merged.location = config.location;
  }
  if ("zone" in params && !merged.zone && config.zone) {
    merged.zone = config.zone;
  }
  if ("parent" in params && !merged.parent && config.project) {
    const expectsLocation =
      method.path.includes("locations") || (method.id ?? "").includes(".locations.");
    merged.parent =
      expectsLocation && config.location
        ? `projects/${config.project}/locations/${config.location}`
        : `projects/${config.project}`;
  }
  return merged;
}
