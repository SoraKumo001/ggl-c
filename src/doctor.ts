import { access, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAuthStatus } from "./auth.js";
import { loadConfig } from "./config.js";

export async function runDoctor(opts: { env?: string; profile?: string } = {}) {
  const nodeVersion = process.version;
  const [major, minor] = nodeVersion.replace(/^v/, "").split(".").map(Number);
  const nodeSupported = major > 22 || (major === 22 && minor >= 18);

  const cwd = process.cwd();
  const configCandidates = ["gxc.config.ts", "gxc.config.mjs", "gxc.config.json"];
  let detectedConfigFile: string | null = null;
  for (const file of configCandidates) {
    try {
      await access(join(cwd, file));
      detectedConfigFile = file;
      break;
    } catch {
      // not found
    }
  }

  const config = await loadConfig(opts.env ?? process.env.GXC_ENV);
  const auth = await getAuthStatus(opts.profile);

  const cacheRoot = join(homedir(), ".cache", "gxc");
  const discoveryDir = join(cacheRoot, "discovery");
  let cachedDiscoveryFiles = 0;
  try {
    const entries = await readdir(discoveryDir);
    cachedDiscoveryFiles = entries.filter((f) => f.endsWith(".json")).length;
  } catch {
    // not created yet
  }

  const dbPath = join(cacheRoot, "index.sqlite");
  let indexedCommands = 0;
  let indexedServices: string[] = [];
  try {
    await access(dbPath);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const countRow = db.prepare("SELECT COUNT(*) as c FROM commands_fts").get() as { c: number };
    const svcRows = db
      .prepare("SELECT DISTINCT service FROM commands_fts ORDER BY service")
      .all() as Array<{ service: string }>;
    indexedCommands = countRow.c;
    indexedServices = svcRows.map((r) => r.service);
    db.close();
  } catch {
    // index not built yet
  }

  return {
    node: {
      version: nodeVersion,
      supported: nodeSupported,
      minimumRecommended: "v22.18.0",
    },
    config: {
      file: detectedConfigFile,
      env: opts.env ?? process.env.GXC_ENV ?? "default",
      resolved: config,
    },
    auth,
    cache: {
      directory: cacheRoot,
      cachedDiscoveryFiles,
      indexedCommands,
      indexedServices,
    },
  };
}
