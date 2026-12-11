#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import {
  getAuthStatus,
  loginWithOAuth,
  logoutAuth,
  registerServiceAccount,
  setupOAuthClient,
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

function writeJson(data: unknown, pretty = Boolean(process.stdout.isTTY)) {
  process.stdout.write(JSON.stringify(data, null, pretty ? 2 : 0) + "\n");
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

async function main() {
  const { positional, flags, boolFlags } = parseArgs(process.argv.slice(2));
  const [cmd, ...rest] = positional;

  if (!cmd || boolFlags.has("help")) {
    process.stderr.write(
      [
        "Usage:",
        "  gxc auth <setup|login|service-account|status|logout> [--client-secret file] [--scopes s1,s2] [--no-browser]",
        "  gxc cli search <query> [--service <name>] [--limit 10]",
        "  gxc cli index [service...]",
        "  gxc schema <service> <resource...> <method> [--depth 3]",
        "  gxc services list [--all]",
        "  gxc open [oauth|oauth-personal|oauth-clients|credentials|library|iam|serviceaccounts|billing|dashboard] [--project id] [--api name] [--print]",
        "  gxc raw <METHOD> <URL> [--body '{...}'|@file|-] [--fields '...'] [--wait] [--dry-run]",
        "  gxc mcp",
        "  gxc <service[@version]> <resource...> <method> [--param val] [--body '{...}'|@file|-] [--fields '...'] [--upload file] [--download file] [--page-all] [--wait] [--env name] [--dry-run]",
      ].join("\n") + "\n"
    );
    process.exit(cmd ? 0 : 1);
  }

  if (cmd === "mcp") {
    await runMcpServer();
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
        })
      );
      return;
    }
    if (sub === "service-account") {
      if (!arg) throw new Error("Usage: gxc auth service-account <key.json> [--scopes ...]");
      writeJson(await registerServiceAccount(arg, scopes));
      return;
    }
    if (sub === "status") {
      writeJson(await getAuthStatus());
      return;
    }
    if (sub === "logout") {
      writeJson(await logoutAuth());
      return;
    }
    throw new Error(`Unknown auth subcommand: "${sub ?? ""}". Use: setup, login, service-account, status, logout`);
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
      writeJson(results);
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
    writeJson(await inspectMethodSchema(rest, depth));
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
      }))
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
    });
    writeJson(result);
    return;
  }

  const body = await loadBody(flags.body);
  const dryRun = boolFlags.has("dry-run");
  const wait = boolFlags.has("wait");
  const pageAll = boolFlags.has("page-all");
  const timeoutSec = flags.timeout ? Number(flags.timeout) : 300;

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
    });
    writeJson(result);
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
    // Already structured JSON from formatApiError
    JSON.parse(message);
    process.stderr.write(message + "\n");
  } catch {
    process.stderr.write(JSON.stringify({ error: message }) + "\n");
  }
  process.exit(1);
});
