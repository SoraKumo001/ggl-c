#!/usr/bin/env node
import { access, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  getAuthStatus,
  listProfiles,
  loginWithOAuth,
  logoutAuth,
  registerServiceAccount,
  setupOAuthClient,
  useProfile,
} from "./auth.js";
import { listServices } from "./discovery.js";
import { executeApiCall, executeRawCall } from "./executor.js";
import { runMcpServer } from "./mcp.js";
import { openConsolePage } from "./open.js";
import { inspectMethodSchema } from "./schema.js";
import { DEFAULT_GCP_SERVICES, indexServices, searchCommands } from "./search.js";

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  const boolFlags = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx !== -1) {
      flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
    } else {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        boolFlags.add(key);
      }
    }
  }
  return { positional, flags, boolFlags };
}

function writeJson(data: unknown, opts: { pretty?: boolean; maxBytes?: number } = {}) {
  const pretty = opts.pretty ?? Boolean(process.stdout.isTTY);
  const serialized = JSON.stringify(data, null, pretty ? 2 : 0);
  const maxBytes = opts.maxBytes ?? (process.env.GXC_MAX_BYTES ? Number(process.env.GXC_MAX_BYTES) : undefined);

  if (maxBytes && maxBytes > 0 && Buffer.byteLength(serialized, "utf8") > maxBytes) {
    const wrapped = {
      truncated: true,
      totalBytes: Buffer.byteLength(serialized, "utf8"),
      maxBytes,
      hint: "Use --fields or a more specific query to narrow the response.",
      preview: serialized.slice(0, Math.max(200, maxBytes - 200)),
    };
    process.stdout.write(JSON.stringify(wrapped, null, pretty ? 2 : 0) + "\n");
    return;
  }

  process.stdout.write(serialized + "\n");
}

async function loadBody(bodyFlag?: string): Promise<unknown> {
  if (!bodyFlag) return undefined;
  if (bodyFlag === "-") {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }
  if (bodyFlag.startsWith("@")) {
    return JSON.parse(await readFile(bodyFlag.slice(1), "utf8"));
  }
  return JSON.parse(bodyFlag);
}

async function initConfigFile(flags: Record<string, string>, force: boolean) {
  const target = join(process.cwd(), "gxc.config.ts");
  if (!force) {
    try {
      await access(target);
      throw new Error("gxc.config.ts already exists. Pass --force to overwrite.");
    } catch (err) {
      if (err instanceof Error && err.message.includes("already exists")) throw err;
    }
  }
  const project = flags.project ?? "my-gcp-project";
  const location = flags.location ?? "asia-northeast1";
  const zone = flags.zone ?? `${location}-a`;
  const template = `import { defineConfig } from "gxc";

export default defineConfig({
  project: "${project}",
  location: "${location}",
  zone: "${zone}",
  env: {
    prod: {
      project: "${project}-prod",
      location: "${location}",
    },
  },
});
`;
  await writeFile(target, template, "utf8");
  return { created: target, project, location, zone };
}

async function main() {
  const { positional, flags, boolFlags } = parseArgs(process.argv.slice(2));
  const [cmd, ...rest] = positional;
  const maxBytes = flags["max-bytes"] ? Number(flags["max-bytes"]) : undefined;

  if (!cmd || boolFlags.has("help")) {
    process.stderr.write(
      [
        "Usage:",
        "  gxc init [--project id] [--location loc] [--zone zone] [--force]",
        "  gxc auth <setup|login|service-account|use|list|status|logout> [--profile name] [--client-secret file] [--scopes s1,s2] [--no-browser]",
        "  gxc cli search <query> [--service <name>] [--limit 10]",
        "  gxc cli index [service...]",
        "  gxc cache clear",
        "  gxc schema <service[@version]> <resource...> <method> [--depth 3]",
        "  gxc services list [--all]",
        "  gxc open [oauth|oauth-personal|oauth-clients|credentials|library|iam|serviceaccounts|billing|dashboard] [--project id] [--api name] [--print]",
        "  gxc raw <METHOD> <URL> [--body '{...}'|@file|-] [--fields '...'] [--quota-project id] [--wait] [--dry-run]",
        "  gxc mcp [--read-only] [--profile name]",
        "  gxc <service[@version]> <resource...> <method> [--param val] [--body '{...}'|@file|-] [--fields '...'] [--upload file] [--download file] [--page-all] [--wait] [--env name] [--profile name] [--quota-project id] [--max-bytes N] [--dry-run]",
      ].join("\n") + "\n"
    );
    process.exit(cmd ? 0 : 1);
  }

  if (cmd === "init") {
    writeJson(await initConfigFile(flags, boolFlags.has("force")));
    return;
  }

  if (cmd === "cache") {
    if (rest[0] === "clear") {
      const cacheRoot = join(homedir(), ".cache", "gxc");
      await rm(cacheRoot, { recursive: true, force: true });
      writeJson({ cleared: cacheRoot });
      return;
    }
    throw new Error(`Unknown cache subcommand: "${rest[0] ?? ""}". Use: clear`);
  }

  if (cmd === "mcp") {
    await runMcpServer({
      readOnly: boolFlags.has("read-only"),
      profile: flags.profile,
    });
    return;
  }

  if (cmd === "auth") {
    const [sub, arg] = rest;
    const scopes = flags.scopes
      ? flags.scopes.split(",").map((s) => s.trim()).filter(Boolean)
      : undefined;

    if (sub === "setup") {
      const file = arg ?? flags["client-secret"];
      if (!file) throw new Error("Usage: gxc auth setup <client_secret.json>");
      writeJson(await setupOAuthClient(file));
      return;
    }
    if (sub === "login") {
      writeJson(
        await loginWithOAuth({
          clientSecretFile: arg ?? flags["client-secret"],
          scopes,
          noBrowser: boolFlags.has("no-browser"),
          profile: flags.profile,
        })
      );
      return;
    }
    if (sub === "service-account") {
      if (!arg) throw new Error("Usage: gxc auth service-account <key.json> [--profile name] [--scopes ...]");
      writeJson(await registerServiceAccount(arg, scopes, flags.profile));
      return;
    }
    if (sub === "use") {
      if (!arg) throw new Error("Usage: gxc auth use <profile>");
      writeJson(await useProfile(arg));
      return;
    }
    if (sub === "list") {
      writeJson(await listProfiles());
      return;
    }
    if (sub === "status") {
      writeJson(await getAuthStatus(flags.profile));
      return;
    }
    if (sub === "logout") {
      writeJson(await logoutAuth(flags.profile));
      return;
    }
    throw new Error(
      `Unknown auth subcommand: "${sub ?? ""}". Use: setup, login, service-account, use, list, status, logout`
    );
  }

  if (cmd === "open") {
    const target = rest[0] ?? "dashboard";
    const result = await openConsolePage(target, {
      project: flags.project,
      api: flags.api,
      env: flags.env,
      printOnly: boolFlags.has("print") || boolFlags.has("dry-run"),
    });
    writeJson(result);
    return;
  }

  if (cmd === "cli") {
    const [sub, ...args] = rest;
    if (sub === "search") {
      const query = args.join(" ");
      if (!query) throw new Error("Search query is required.");
      const results = await searchCommands(query, {
        service: flags.service,
        limit: flags.limit ? Number(flags.limit) : 10,
      });
      writeJson(results, { maxBytes });
      return;
    }
    if (sub === "index") {
      const targets = args.length > 0 ? args : DEFAULT_GCP_SERVICES;
      writeJson(await indexServices(targets));
      return;
    }
    throw new Error(`Unknown cli subcommand: "${sub}"`);
  }

  if (cmd === "schema") {
    const depth = flags.depth ? Number(flags.depth) : 3;
    writeJson(await inspectMethodSchema(rest, depth), { maxBytes });
    return;
  }

  if (cmd === "services" && rest[0] === "list") {
    const includeAll = boolFlags.has("all");
    const items = await listServices(includeAll);
    writeJson(
      items.map(({ name, version, title, preferred }) => ({
        name,
        version,
        preferred: Boolean(preferred),
        title,
      })),
      { maxBytes }
    );
    return;
  }

  if (cmd === "raw") {
    const [httpMethod, url] = rest;
    if (!httpMethod || !url) {
      throw new Error("Usage: gxc raw <METHOD> <URL>");
    }
    const result = await executeRawCall({
      httpMethod,
      url,
      fields: flags.fields,
      body: await loadBody(flags.body),
      dryRun: boolFlags.has("dry-run"),
      wait: boolFlags.has("wait"),
      timeoutSec: flags.timeout ? Number(flags.timeout) : 300,
      env: flags.env,
      profile: flags.profile,
      quotaProject: flags["quota-project"],
      noQuotaProject: boolFlags.has("no-quota-project"),
    });
    writeJson(result, { maxBytes });
    return;
  }

  const body = await loadBody(flags.body);
  const dryRun = boolFlags.has("dry-run");
  const wait = boolFlags.has("wait");
  const pageAll = boolFlags.has("page-all");
  const timeoutSec = flags.timeout ? Number(flags.timeout) : 300;
  const noQuotaProject = boolFlags.has("no-quota-project");

  if (!pageAll || dryRun) {
    const result = await executeApiCall({
      service: cmd,
      segments: rest,
      flags,
      body,
      dryRun,
      wait,
      timeoutSec,
      env: flags.env,
      profile: flags.profile,
      quotaProject: flags["quota-project"],
      noQuotaProject,
    });
    writeJson(result, { maxBytes });
    return;
  }

  let pageToken: string | undefined = flags.pageToken;
  do {
    const reqFlags = pageToken ? { ...flags, pageToken } : flags;
    const parsed = await executeApiCall({
      service: cmd,
      segments: rest,
      flags: reqFlags,
      body,
      wait,
      timeoutSec,
      env: flags.env,
      profile: flags.profile,
      quotaProject: flags["quota-project"],
      noQuotaProject,
    });
    process.stdout.write(JSON.stringify(parsed) + "\n");
    const next = (parsed as { nextPageToken?: unknown }).nextPageToken;
    pageToken = typeof next === "string" ? next : undefined;
    if (pageToken) process.stderr.write("Fetching next page...\n");
  } while (pageToken);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  try {
    JSON.parse(message);
    process.stderr.write(message + "\n");
  } catch {
    process.stderr.write(JSON.stringify({ error: message }) + "\n");
  }
  process.exit(1);
});
