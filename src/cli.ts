#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { access, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getAuthStatus,
  listProfiles,
  loginWithOAuth,
  logoutAuth,
  registerServiceAccount,
  resolveScopes,
  SCOPE_BUNDLES,
  setupOAuthClient,
  useProfile,
} from "./auth.js";
import { bigQueryDatasets, bigQueryQuery, bigQuerySchema, bigQueryTables } from "./bigquery.js";
import { generateCompletion } from "./completion.js";
import { listServices } from "./discovery.js";
import { runDoctor } from "./doctor.js";
import { executeApiCall, executeRawCall } from "./executor.js";
import {
  fcmSend,
  firestoreDelete,
  firestoreGet,
  firestoreList,
  firestoreQuery,
  firestoreSet,
} from "./firebase.js";
import { formatOutput, type OutputFormat } from "./format.js";
import { gcsCat, gcsCp, gcsLs, gcsMb, gcsRb, gcsRm, gcsSignUrl, gcsStat } from "./gcs.js";
import { runMcpServer } from "./mcp.js";
import { openConsolePage } from "./open.js";
import { inspectMethodSchema } from "./schema.js";
import {
  DEFAULT_FIREBASE_SERVICES,
  DEFAULT_GCP_SERVICES,
  DEFAULT_WORKSPACE_SERVICES,
  indexServices,
  searchCommands,
} from "./search.js";
import { secretDelete, secretGet, secretList, secretSet, secretVersions } from "./secret.js";
import {
  calendarList,
  driveDownload,
  driveLs,
  exportDriveFile,
  gmailList,
  gmailRead,
  sendGmailMessage,
  sheetsAppend,
  sheetsGet,
  uploadDriveFile,
} from "./workspace.js";

const KNOWN_BOOL_FLAGS = new Set([
  "help",
  "version",
  "dry-run",
  "estimate",
  "no-response",
  "force",
  "no-browser",
  "read-only",
  "no-quota-project",
  "recursive",
  "resumable",
  "print",
  "wait",
  "page-all",
  "all",
  "workspace",
  "firebase",
  "all-defaults",
]);

export function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  const multiFlags: Record<string, string[]> = {};
  const boolFlags = new Set<string>();

  const pushFlag = (key: string, val: string) => {
    flags[key] = val;
    if (!multiFlags[key]) multiFlags[key] = [];
    multiFlags[key].push(val);
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx !== -1) {
      pushFlag(arg.slice(2, eqIdx), arg.slice(eqIdx + 1));
    } else {
      const key = arg.slice(2);
      if (KNOWN_BOOL_FLAGS.has(key)) {
        boolFlags.add(key);
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        pushFlag(key, next);
        i++;
      } else {
        boolFlags.add(key);
      }
    }
  }
  return { positional, flags, multiFlags, boolFlags };
}

let activeFormat: OutputFormat = "json";

export function sliceUtf8ByBytes(input: string, maxBytes: number): string {
  const buf = Buffer.from(input, "utf8");
  if (buf.length <= maxBytes) return input;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString("utf8");
}

function writeJson(data: unknown, opts: { pretty?: boolean; maxBytes?: number } = {}) {
  const pretty = opts.pretty ?? Boolean(process.stdout.isTTY);
  const serialized = formatOutput(data, activeFormat, pretty);
  const maxBytes =
    opts.maxBytes ?? (process.env.GXC_MAX_BYTES ? Number(process.env.GXC_MAX_BYTES) : undefined);

  const totalBytes = Buffer.byteLength(serialized, "utf8");
  if (maxBytes && maxBytes > 0 && totalBytes > maxBytes) {
    const wrapped = {
      truncated: true,
      totalBytes,
      maxBytes,
      hint: "Use --fields or a more specific query to narrow the response.",
      preview: sliceUtf8ByBytes(serialized, Math.max(200, maxBytes - 200)),
    };
    process.stdout.write(`${JSON.stringify(wrapped, null, pretty ? 2 : 0)}\n`);
    return;
  }

  process.stdout.write(`${serialized}\n`);
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

async function loadTextValue(flag: string): Promise<string> {
  if (flag === "-") return (await readStdinText()).replace(/\r?\n$/, "");
  if (flag.startsWith("@")) return readFile(flag.slice(1), "utf8");
  return flag;
}

async function loadBody(bodyFlag?: string): Promise<unknown> {
  if (!bodyFlag) return undefined;
  if (bodyFlag === "-") {
    return JSON.parse(await readStdinText());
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
  const template = `export default {
  project: "${project}",
  location: "${location}",
  zone: "${zone}",
  env: {
    prod: {
      project: "${project}-prod",
      location: "${location}",
    },
  },
};
`;
  await writeFile(target, template, "utf8");
  return { created: target, project, location, zone };
}

async function getPackageVersion(): Promise<string> {
  const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
  const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as { version?: string };
  return pkg.version ?? "0.0.0";
}

async function installSkill(targetDir: string) {
  const srcSkill = join(dirname(fileURLToPath(import.meta.url)), "..", "skills", "SKILL.md");
  const destDir = join(resolve(targetDir), "ggl-c");
  const destFile = join(destDir, "SKILL.md");
  await mkdir(destDir, { recursive: true });
  await copyFile(srcSkill, destFile);
  return { installed: destFile };
}

async function main() {
  const { positional, flags, multiFlags, boolFlags } = parseArgs(process.argv.slice(2));
  const [cmd, ...rest] = positional;
  const maxBytes = flags["max-bytes"] ? Number(flags["max-bytes"]) : undefined;
  const impersonateServiceAccount = flags["impersonate-service-account"];
  const httpTimeoutSec = flags["http-timeout"] ? Number(flags["http-timeout"]) : undefined;

  if (flags.format) {
    if (flags.format !== "json" && flags.format !== "table" && flags.format !== "csv") {
      throw new Error(`Invalid --format "${flags.format}". Use: json, table, csv`);
    }
    activeFormat = flags.format;
  }

  if (boolFlags.has("version") || cmd === "version") {
    writeJson({ name: "ggl-c", version: await getPackageVersion() });
    return;
  }

  if (!cmd || boolFlags.has("help")) {
    process.stderr.write(
      `${[
        "Usage:",
        "  ggl-c --version",
        "  ggl-c doctor [--env name] [--profile name]",
        "  ggl-c completion <bash|zsh|fish|powershell>",
        "  ggl-c init [--project id] [--location loc] [--zone zone] [--force]",
        "  ggl-c skills install --dir <path>",
        "  ggl-c auth <setup|login|service-account|use|list|bundles|status|logout> [--profile name] [--bundle name] [--client-secret file] [--scopes s1,s2] [--no-browser]",
        "  ggl-c cli search <query> [--service <name>] [--limit 10]",
        "  ggl-c cli index [service...] [--workspace] [--firebase] [--all-defaults]",
        "  ggl-c secret <get|set|list|versions|delete> [name] [--version latest] [--value text|@file|-] [--project id] [--dry-run]",
        "  ggl-c bq <query|datasets|tables|schema> [sql|dataset|dataset.table] [--project id] [--location loc] [--max-results N] [--estimate] [--dry-run]",
        "  ggl-c ws gmail <list|read|send> [--query q] [--to email] [--subject text] [--body text] [--dry-run]",
        "  ggl-c ws drive <ls|download|export|upload> [--file-id id] [--mime-type type] [--out file] [--file path] [--dry-run]",
        "  ggl-c ws sheets <get|append> --id <spreadsheetId> --range <A1> [--values '[[...]]'] [--dry-run]",
        "  ggl-c ws calendar list [--calendar primary] [--days 7] [--max-results 20]",
        "  ggl-c fb firestore <get|set|delete|list|query> [--doc col/id] [--collection col] [--where expr] [--order-by f:desc] [--body '{...}'] [--dry-run]",
        "  ggl-c fb fcm send (--token <t> | --topic <t>) --title <text> --body <text> [--project id] [--dry-run]",
        "  ggl-c gcs <ls|cp|rm|cat|stat|mb|rb|sign-url> [gs://bucket/path...] [--recursive] [--resumable] [--expires 3600] [--dry-run]",
        "  ggl-c cache clear",
        "  ggl-c schema <service[@version]> <resource...> <method> [--depth 3] [--no-response]",
        "  ggl-c services list [--all]",
        "  ggl-c open [oauth|oauth-personal|oauth-clients|credentials|library|iam|serviceaccounts|billing|firebase|dashboard] [--project id] [--api name] [--print]",
        "  ggl-c raw <METHOD> <URL> [--body '{...}'|@file|-] [--fields '...'] [--quota-project id] [--wait] [--dry-run]",
        "  ggl-c mcp [--read-only] [--profile name]",
        "  ggl-c <service[@version]> <resource...> <method> [--param val] [--body '{...}'|@file|-] [--fields '...'] [--format json|table|csv] [--upload file] [--download file] [--page-all] [--wait] [--env name] [--profile name] [--impersonate-service-account email] [--quota-project id] [--http-timeout sec] [--max-bytes N] [--dry-run]",
      ].join("\n")}\n`,
    );
    process.exit(cmd ? 0 : 1);
  }

  if (cmd === "doctor") {
    writeJson(await runDoctor({ env: flags.env, profile: flags.profile }), { maxBytes });
    return;
  }

  if (cmd === "completion") {
    const shell = rest[0] ?? "bash";
    process.stdout.write(generateCompletion(shell));
    return;
  }

  if (cmd === "skills") {
    if (rest[0] === "install") {
      const dir = flags.dir ?? rest[1];
      if (!dir) throw new Error("Usage: ggl-c skills install --dir <skills-folder>");
      writeJson(await installSkill(dir));
      return;
    }
    throw new Error(`Unknown skills subcommand: "${rest[0] ?? ""}". Use: install`);
  }

  if (cmd === "secret") {
    const [action, name] = rest;
    const dryRun = boolFlags.has("dry-run");
    if (action === "list") {
      writeJson(
        await secretList({
          project: flags.project,
          env: flags.env,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
        { maxBytes },
      );
      return;
    }
    if (action === "versions") {
      if (!name) throw new Error("Usage: ggl-c secret versions <name> [--project id]");
      writeJson(
        await secretVersions({
          name,
          project: flags.project,
          env: flags.env,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
        { maxBytes },
      );
      return;
    }
    if (action === "delete") {
      if (!name) throw new Error("Usage: ggl-c secret delete <name> [--project id]");
      writeJson(
        await secretDelete({
          name,
          project: flags.project,
          env: flags.env,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
      );
      return;
    }
    if (action === "get") {
      if (!name)
        throw new Error("Usage: ggl-c secret get <name> [--version latest] [--project id]");
      writeJson(
        await secretGet({
          name,
          version: flags.version,
          project: flags.project,
          env: flags.env,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
      );
      return;
    }
    if (action === "set") {
      if (!name || flags.value === undefined) {
        throw new Error("Usage: ggl-c secret set <name> --value <text|@file|-> [--project id]");
      }
      const value = await loadTextValue(flags.value);
      writeJson(
        await secretSet({
          name,
          value,
          project: flags.project,
          env: flags.env,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
      );
      return;
    }
    throw new Error(
      `Unknown secret command: "${action ?? ""}". Use: get, set, list, versions, delete`,
    );
  }

  if (cmd === "bq") {
    const [action, ...sqlParts] = rest;
    const dryRun = boolFlags.has("dry-run");
    if (action === "query") {
      const sql = sqlParts.join(" ") || flags.sql;
      if (!sql) throw new Error("Usage: ggl-c bq query <sql> [--project id] [--location loc]");
      writeJson(
        await bigQueryQuery({
          sql,
          project: flags.project,
          location: flags.location,
          maxResults: flags["max-results"] ? Number(flags["max-results"]) : undefined,
          estimate: boolFlags.has("estimate"),
          env: flags.env,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
        { maxBytes },
      );
      return;
    }
    if (action === "datasets") {
      writeJson(
        await bigQueryDatasets({
          project: flags.project,
          env: flags.env,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
        { maxBytes },
      );
      return;
    }
    if (action === "tables") {
      const dataset = sqlParts[0] ?? flags.dataset;
      if (!dataset) throw new Error("Usage: ggl-c bq tables <dataset> [--project id]");
      writeJson(
        await bigQueryTables({
          dataset,
          project: flags.project,
          env: flags.env,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
        { maxBytes },
      );
      return;
    }
    if (action === "schema") {
      const datasetTable = sqlParts[0] ?? flags.table;
      if (!datasetTable) throw new Error("Usage: ggl-c bq schema <dataset.table> [--project id]");
      writeJson(
        await bigQuerySchema({
          datasetTable,
          project: flags.project,
          env: flags.env,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
        { maxBytes },
      );
      return;
    }
    throw new Error(`Unknown bq command: "${action ?? ""}". Use: query, datasets, tables, schema`);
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
    const rawScopes = flags.scopes
      ? flags.scopes
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const scopes =
      flags.bundle || rawScopes
        ? resolveScopes({ bundle: flags.bundle, scopes: rawScopes })
        : undefined;

    if (sub === "bundles") {
      writeJson(SCOPE_BUNDLES);
      return;
    }
    if (sub === "setup") {
      const file = arg ?? flags["client-secret"];
      if (!file) throw new Error("Usage: ggl-c auth setup <client_secret.json>");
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
        }),
      );
      return;
    }
    if (sub === "service-account") {
      if (!arg)
        throw new Error(
          "Usage: ggl-c auth service-account <key.json> [--profile name] [--bundle ...] [--scopes ...]",
        );
      writeJson(await registerServiceAccount(arg, scopes, flags.profile));
      return;
    }
    if (sub === "use") {
      if (!arg) throw new Error("Usage: ggl-c auth use <profile>");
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
      `Unknown auth subcommand: "${sub ?? ""}". Use: setup, login, service-account, use, list, bundles, status, logout`,
    );
  }

  if (cmd === "ws") {
    const [service, action, arg] = rest;
    const dryRun = boolFlags.has("dry-run");

    if (service === "gmail" && action === "list") {
      writeJson(
        await gmailList({
          query: flags.query ?? flags.q ?? arg,
          maxResults: flags["max-results"] ? Number(flags["max-results"]) : undefined,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
        { maxBytes },
      );
      return;
    }
    if (service === "gmail" && action === "read") {
      const messageId = arg ?? flags.id ?? flags["message-id"];
      if (!messageId) throw new Error("Usage: ggl-c ws gmail read <message-id>");
      writeJson(
        await gmailRead({
          messageId,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
        { maxBytes },
      );
      return;
    }
    if (service === "gmail" && action === "send") {
      if (!flags.to || !flags.subject || flags.body === undefined) {
        throw new Error("Usage: ggl-c ws gmail send --to <email> --subject <text> --body <text>");
      }
      writeJson(
        await sendGmailMessage({
          to: flags.to,
          subject: flags.subject,
          body: flags.body,
          cc: flags.cc,
          bcc: flags.bcc,
          from: flags.from,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
      );
      return;
    }
    if (service === "drive" && action === "ls") {
      writeJson(
        await driveLs({
          query: flags.query ?? flags.q ?? arg,
          folderId: flags.folder,
          maxResults: flags["max-results"] ? Number(flags["max-results"]) : undefined,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
        { maxBytes },
      );
      return;
    }
    if (service === "drive" && action === "download") {
      const fileId = flags["file-id"] ?? flags.fileId ?? arg;
      const outPath = flags.out ?? flags.download;
      if (!fileId || !outPath) {
        throw new Error("Usage: ggl-c ws drive download --file-id <id> --out <file>");
      }
      writeJson(
        await driveDownload({
          fileId,
          outPath,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
      );
      return;
    }
    if (service === "drive" && action === "export") {
      const fileId = flags["file-id"] ?? flags.fileId;
      const mimeType = flags["mime-type"] ?? flags.mimeType;
      const outPath = flags.out ?? flags.download;
      if (!fileId || !mimeType || !outPath) {
        throw new Error(
          "Usage: ggl-c ws drive export --file-id <id> --mime-type <pdf|md|...> --out <file>",
        );
      }
      writeJson(
        await exportDriveFile({
          fileId,
          mimeType,
          outPath,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
      );
      return;
    }
    if (service === "drive" && action === "upload") {
      const filePath = flags.file ?? flags.upload;
      if (!filePath) {
        throw new Error(
          "Usage: ggl-c ws drive upload --file <path> [--name <name>] [--folder <id>]",
        );
      }
      writeJson(
        await uploadDriveFile({
          filePath,
          name: flags.name,
          folderId: flags.folder,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
      );
      return;
    }
    if (service === "sheets" && action === "get") {
      const spreadsheetId = flags.id ?? flags["spreadsheet-id"] ?? arg;
      if (!spreadsheetId || !flags.range) {
        throw new Error("Usage: ggl-c ws sheets get --id <spreadsheetId> --range <Sheet1!A1:D20>");
      }
      writeJson(
        await sheetsGet({
          spreadsheetId,
          range: flags.range,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
        { maxBytes },
      );
      return;
    }
    if (service === "sheets" && action === "append") {
      const spreadsheetId = flags.id ?? flags["spreadsheet-id"] ?? arg;
      if (!spreadsheetId || !flags.range || !flags.values) {
        throw new Error(
          "Usage: ggl-c ws sheets append --id <spreadsheetId> --range <Sheet1!A1> --values '[[...]]'",
        );
      }
      const values = JSON.parse(flags.values) as unknown[][];
      writeJson(
        await sheetsAppend({
          spreadsheetId,
          range: flags.range,
          values,
          valueInputOption: flags["value-input-option"],
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
      );
      return;
    }
    if (service === "calendar" && action === "list") {
      writeJson(
        await calendarList({
          calendarId: flags.calendar,
          days: flags.days ? Number(flags.days) : undefined,
          maxResults: flags["max-results"] ? Number(flags["max-results"]) : undefined,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
        { maxBytes },
      );
      return;
    }
    throw new Error(
      `Unknown ws command: "${rest.join(" ")}". Use: gmail <list|read|send>, drive <ls|download|export|upload>, sheets <get|append>, calendar list`,
    );
  }

  if (cmd === "fb") {
    const [service, action] = rest;
    const dryRun = boolFlags.has("dry-run");

    if (service === "firestore" && action === "get") {
      if (!flags.doc)
        throw new Error("Usage: ggl-c fb firestore get --doc <collection/id> [--project id]");
      writeJson(
        await firestoreGet({
          docPath: flags.doc,
          project: flags.project,
          database: flags.database,
          env: flags.env,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
        { maxBytes },
      );
      return;
    }
    if (service === "firestore" && action === "set") {
      if (!flags.doc || !flags.body) {
        throw new Error(
          "Usage: ggl-c fb firestore set --doc <collection/id> --body '{...}' [--project id]",
        );
      }
      const data = (await loadBody(flags.body)) as Record<string, unknown>;
      writeJson(
        await firestoreSet({
          docPath: flags.doc,
          data,
          project: flags.project,
          database: flags.database,
          env: flags.env,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
      );
      return;
    }
    if (service === "firestore" && action === "delete") {
      if (!flags.doc)
        throw new Error("Usage: ggl-c fb firestore delete --doc <collection/id> [--project id]");
      writeJson(
        await firestoreDelete({
          docPath: flags.doc,
          project: flags.project,
          database: flags.database,
          env: flags.env,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
      );
      return;
    }
    if (service === "firestore" && action === "list") {
      if (!flags.collection)
        throw new Error("Usage: ggl-c fb firestore list --collection <col> [--limit 20]");
      writeJson(
        await firestoreList({
          collectionPath: flags.collection,
          pageSize: flags.limit ? Number(flags.limit) : undefined,
          project: flags.project,
          database: flags.database,
          env: flags.env,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
        { maxBytes },
      );
      return;
    }
    if (service === "firestore" && action === "query") {
      if (!flags.collection)
        throw new Error(
          "Usage: ggl-c fb firestore query --collection <col> [--where 'a==1'] [--order-by 'b:desc'] [--limit 20]",
        );
      writeJson(
        await firestoreQuery({
          collectionPath: flags.collection,
          where: multiFlags.where,
          orderBy: flags["order-by"],
          limit: flags.limit ? Number(flags.limit) : undefined,
          project: flags.project,
          database: flags.database,
          env: flags.env,
          profile: flags.profile,
          impersonateServiceAccount,
          dryRun,
        }),
        { maxBytes },
      );
      return;
    }
    if (service === "fcm" && action === "send") {
      if ((!flags.token && !flags.topic) || !flags.title || flags.body === undefined) {
        throw new Error(
          "Usage: ggl-c fb fcm send (--token <t> | --topic <t>) --title <text> --body <text>",
        );
      }
      writeJson(
        await fcmSend({
          token: flags.token,
          topic: flags.topic,
          title: flags.title,
          body: flags.body,
          data: flags.data ? (JSON.parse(flags.data) as Record<string, string>) : undefined,
          project: flags.project,
          env: flags.env,
          profile: flags.profile,
          dryRun,
        }),
      );
      return;
    }
    throw new Error(
      `Unknown fb command: "${rest.join(" ")}". Use: firestore <get|set|delete|list|query>, fcm send`,
    );
  }

  if (cmd === "gcs") {
    const [action, a1, a2] = rest;
    const common = {
      project: flags.project,
      env: flags.env,
      profile: flags.profile,
      impersonateServiceAccount,
      quotaProject: flags["quota-project"],
      noQuotaProject: boolFlags.has("no-quota-project"),
      dryRun: boolFlags.has("dry-run"),
    };

    if (action === "ls") {
      writeJson(await gcsLs(a1, { ...common, fields: flags.fields }), { maxBytes });
      return;
    }
    if (action === "stat") {
      if (!a1) throw new Error("Usage: ggl-c gcs stat gs://<bucket>[/<object>]");
      writeJson(await gcsStat(a1, common), { maxBytes });
      return;
    }
    if (action === "mb") {
      if (!a1) throw new Error("Usage: ggl-c gcs mb gs://<bucket> [--project id] [--location loc]");
      writeJson(await gcsMb(a1, { ...common, location: flags.location }));
      return;
    }
    if (action === "rb") {
      if (!a1) throw new Error("Usage: ggl-c gcs rb gs://<bucket>");
      writeJson(await gcsRb(a1, common));
      return;
    }
    if (action === "sign-url") {
      if (!a1)
        throw new Error(
          "Usage: ggl-c gcs sign-url gs://<bucket>/<object> [--expires 3600] [--method GET]",
        );
      writeJson(
        await gcsSignUrl(a1, {
          ...common,
          method: flags.method,
          expiresSec: flags.expires ? Number(flags.expires) : undefined,
          serviceAccount: flags["service-account"],
        }),
      );
      return;
    }
    if (action === "rm") {
      if (!a1) throw new Error("Usage: ggl-c gcs rm gs://<bucket>/<object> [--recursive]");
      writeJson(
        await gcsRm(a1, {
          ...common,
          recursive: boolFlags.has("recursive"),
          concurrency: flags.concurrency ? Number(flags.concurrency) : undefined,
        }),
        { maxBytes },
      );
      return;
    }
    if (action === "cat") {
      if (!a1) throw new Error("Usage: ggl-c gcs cat gs://<bucket>/<object>");
      const out = await gcsCat(a1, common);
      if (typeof out === "string" || Buffer.isBuffer(out)) {
        process.stdout.write(out);
      } else {
        writeJson(out);
      }
      return;
    }
    if (action === "cp") {
      if (!a1 || !a2)
        throw new Error("Usage: ggl-c gcs cp <src> <dst> [--recursive] [--resumable]");
      writeJson(
        await gcsCp(a1, a2, {
          ...common,
          recursive: boolFlags.has("recursive"),
          resumable: boolFlags.has("resumable"),
          concurrency: flags.concurrency ? Number(flags.concurrency) : undefined,
        }),
        { maxBytes },
      );
      return;
    }
    throw new Error(
      `Unknown gcs command: "${action ?? ""}". Use: ls, cp, rm, cat, stat, mb, rb, sign-url`,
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
      const targets =
        args.length > 0
          ? args
          : boolFlags.has("all-defaults")
            ? [...DEFAULT_GCP_SERVICES, ...DEFAULT_WORKSPACE_SERVICES, ...DEFAULT_FIREBASE_SERVICES]
            : boolFlags.has("firebase")
              ? DEFAULT_FIREBASE_SERVICES
              : boolFlags.has("workspace")
                ? DEFAULT_WORKSPACE_SERVICES
                : DEFAULT_GCP_SERVICES;
      writeJson(await indexServices(targets));
      return;
    }
    throw new Error(`Unknown cli subcommand: "${sub}"`);
  }

  if (cmd === "schema") {
    const depth = flags.depth ? Number(flags.depth) : 3;
    const includeResponse = !boolFlags.has("no-response");
    writeJson(await inspectMethodSchema(rest, depth, includeResponse), { maxBytes });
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
      { maxBytes },
    );
    return;
  }

  if (cmd === "raw") {
    const [httpMethod, url] = rest;
    if (!httpMethod || !url) {
      throw new Error("Usage: ggl-c raw <METHOD> <URL>");
    }
    const result = await executeRawCall({
      httpMethod,
      url,
      fields: flags.fields,
      body: await loadBody(flags.body),
      dryRun: boolFlags.has("dry-run"),
      wait: boolFlags.has("wait"),
      timeoutSec: flags.timeout ? Number(flags.timeout) : 300,
      httpTimeoutSec,
      env: flags.env,
      profile: flags.profile,
      impersonateServiceAccount,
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
      httpTimeoutSec,
      env: flags.env,
      profile: flags.profile,
      impersonateServiceAccount,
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
      httpTimeoutSec,
      env: flags.env,
      profile: flags.profile,
      impersonateServiceAccount,
      quotaProject: flags["quota-project"],
      noQuotaProject,
    });
    writeJson(parsed, { pretty: false, maxBytes });
    const next = (parsed as { nextPageToken?: unknown }).nextPageToken;
    pageToken = typeof next === "string" ? next : undefined;
    if (pageToken) process.stderr.write("Fetching next page...\n");
  } while (pageToken);
}

const isDirectRun =
  process.argv[1] &&
  realpathSync(resolve(fileURLToPath(import.meta.url))) === realpathSync(resolve(process.argv[1]));

if (isDirectRun) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    try {
      JSON.parse(message);
      process.stderr.write(`${message}\n`);
    } catch {
      process.stderr.write(`${JSON.stringify({ error: message })}\n`);
    }
    process.exit(1);
  });
}
