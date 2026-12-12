import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { getAuthStatus } from "./auth.js";
import { bigQueryDatasets, bigQueryQuery, bigQuerySchema, bigQueryTables } from "./bigquery.js";
import { loadConfig } from "./config.js";
import { executeApiCall, executeRawCall } from "./executor.js";
import {
  fcmSend,
  firestoreDelete,
  firestoreGet,
  firestoreList,
  firestoreQuery,
  firestoreSet,
} from "./firebase.js";
import { gcsCat, gcsCp, gcsLs, gcsMb, gcsRb, gcsRm, gcsSignUrl, gcsStat } from "./gcs.js";
import { inspectMethodSchema } from "./schema.js";
import { searchCommands } from "./search.js";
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

function getMcpVersion(): string {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

interface RpcRequest {
  jsonrpc: "2.0";
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: "gxc_search",
    description: "Search Google Cloud REST API commands by natural language intent.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keywords or intent (e.g. 'list cloud run services')",
        },
        service: {
          type: "string",
          description: "Optional service filter (e.g. 'run', 'compute', 'storage')",
        },
        limit: { type: "number", description: "Max results (default 10)" },
      },
      required: ["query"],
    },
  },
  {
    name: "gxc_schema",
    description:
      "Inspect required parameters, request body, and response schema for a Google Cloud API method.",
    inputSchema: {
      type: "object",
      properties: {
        methodPath: {
          type: "string",
          description: "Dot or space path, e.g. 'run.projects.locations.services.create'",
        },
        depth: { type: "number", description: "Max schema expansion depth (default 3)" },
        includeResponse: {
          type: "boolean",
          description: "Include responseBody schema (default true)",
        },
      },
      required: ["methodPath"],
    },
  },
  {
    name: "gxc_call",
    description:
      "Execute a Google Cloud REST API method via ggl-c. Use dryRun=true to preview mutations first.",
    inputSchema: {
      type: "object",
      properties: {
        service: { type: "string", description: "Service name (e.g. 'run', 'storage')" },
        segments: {
          type: "array",
          items: { type: "string" },
          description: "Resource/method path segments",
        },
        params: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Path/query flags",
        },
        fields: { type: "string", description: "Partial response fields expression" },
        body: { type: "object", description: "Optional JSON request body" },
        dryRun: { type: "boolean", description: "Preview HTTP request without executing" },
        wait: { type: "boolean", description: "Wait for Long-Running Operation completion" },
        pageAll: { type: "boolean", description: "Fetch all pages when nextPageToken is present" },
        maxBytes: { type: "number", description: "Optional max response byte budget" },
        timeoutSec: { type: "number", description: "LRO wait timeout in seconds (default 300)" },
        env: { type: "string", description: "Environment name in gxc.config.ts" },
      },
      required: ["service", "segments"],
    },
  },
  {
    name: "gxc_raw",
    description:
      "Execute any Google REST API URL directly when a service is not in Google Discovery.",
    inputSchema: {
      type: "object",
      properties: {
        httpMethod: { type: "string", description: "HTTP method (GET, POST, PATCH, DELETE, etc.)" },
        url: { type: "string", description: "Full HTTPS *.googleapis.com endpoint URL" },
        fields: { type: "string", description: "Optional partial response fields" },
        body: { type: "object", description: "Optional JSON request body" },
        dryRun: { type: "boolean", description: "Preview HTTP request without executing" },
        wait: { type: "boolean", description: "Wait for Long-Running Operation completion" },
        timeoutSec: { type: "number", description: "LRO wait timeout in seconds (default 300)" },
      },
      required: ["httpMethod", "url"],
    },
  },
  {
    name: "gxc_gcs",
    description: "Operate Cloud Storage (ls, stat, cat, cp, rm, mb, rb, sign-url).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["ls", "stat", "cat", "cp", "rm", "mb", "rb", "sign-url"],
        },
        uri: { type: "string", description: "gs://bucket/object URI" },
        dst: { type: "string", description: "Destination URI or path (for cp)" },
        project: { type: "string" },
        location: { type: "string" },
        fields: { type: "string" },
        recursive: { type: "boolean" },
        resumable: { type: "boolean" },
        expiresSec: { type: "number" },
        method: { type: "string" },
        serviceAccount: { type: "string" },
        dryRun: { type: "boolean" },
      },
      required: ["action"],
    },
  },
  {
    name: "gxc_bq",
    description: "Query BigQuery or inspect datasets, tables, schemas, and scan estimates.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["query", "estimate", "datasets", "tables", "schema"],
        },
        sql: { type: "string", description: "Standard SQL (for query/estimate)" },
        dataset: { type: "string", description: "Dataset ID (for tables)" },
        datasetTable: { type: "string", description: "dataset.table (for schema)" },
        project: { type: "string" },
        location: { type: "string" },
        maxResults: { type: "number" },
        dryRun: { type: "boolean" },
      },
      required: ["action"],
    },
  },
  {
    name: "gxc_secret",
    description: "Manage Secret Manager secrets with automatic Base64 encoding/decoding.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "versions", "get", "set", "delete"],
        },
        name: { type: "string" },
        version: { type: "string" },
        value: { type: "string" },
        project: { type: "string" },
        dryRun: { type: "boolean" },
      },
      required: ["action"],
    },
  },
  {
    name: "gxc_workspace",
    description:
      "Operate Google Workspace (gmail.list, gmail.read, gmail.send, drive.ls, drive.upload, drive.export, drive.download, sheets.get, sheets.append, calendar.list).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "gmail.list",
            "gmail.read",
            "gmail.send",
            "drive.ls",
            "drive.upload",
            "drive.export",
            "drive.download",
            "sheets.get",
            "sheets.append",
            "calendar.list",
          ],
        },
        query: { type: "string" },
        messageId: { type: "string" },
        to: { type: "string" },
        subject: { type: "string" },
        body: { type: "string" },
        cc: { type: "string" },
        bcc: { type: "string" },
        fileId: { type: "string" },
        mimeType: { type: "string" },
        outPath: { type: "string" },
        filePath: { type: "string" },
        name: { type: "string" },
        folderId: { type: "string" },
        spreadsheetId: { type: "string" },
        range: { type: "string" },
        values: { type: "array" },
        calendarId: { type: "string" },
        days: { type: "number" },
        maxResults: { type: "number" },
        dryRun: { type: "boolean" },
      },
      required: ["action"],
    },
  },
  {
    name: "gxc_firebase",
    description: "Operate Firebase Firestore (get, set, delete, list, query) and FCM (fcm.send).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "firestore.get",
            "firestore.set",
            "firestore.delete",
            "firestore.list",
            "firestore.query",
            "fcm.send",
          ],
        },
        docPath: { type: "string" },
        collectionPath: { type: "string" },
        data: { type: "object" },
        where: { type: "array", items: { type: "string" } },
        orderBy: { type: "string" },
        limit: { type: "number" },
        database: { type: "string" },
        token: { type: "string" },
        topic: { type: "string" },
        title: { type: "string" },
        body: { type: "string" },
        project: { type: "string" },
        dryRun: { type: "boolean" },
      },
      required: ["action"],
    },
  },
];

const RESOURCES = [
  {
    uri: "gxc://config",
    name: "Resolved ggl-c config",
    mimeType: "application/json",
    description: "Resolved project, quotaProject, location, and zone from gxc.config.* and env.",
  },
  {
    uri: "gxc://auth/status",
    name: "Active auth status",
    mimeType: "application/json",
    description: "Currently active authentication profile and token metadata.",
  },
  {
    uri: "gxc://skills/ggl-c",
    name: "ggl-c Agent Skill Guide",
    mimeType: "text/markdown",
    description: "Bundled SKILL.md workflow instructions for using ggl-c.",
  },
];

function send(msg: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
}

function assertWritable(readOnly: boolean | undefined, actionLabel: string) {
  if (readOnly) {
    throw new Error(`Blocked by --read-only mode: "${actionLabel}" is disabled.`);
  }
}

function truncateResult(output: unknown, maxBytes?: number): string {
  const text = JSON.stringify(output);
  if (!maxBytes || maxBytes <= 0 || Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  return JSON.stringify({
    truncated: true,
    totalBytes: Buffer.byteLength(text, "utf8"),
    maxBytes,
    hint: "Use fields or narrower filters to reduce response size.",
    preview: text.slice(0, Math.max(200, maxBytes - 200)),
  });
}

export interface McpServerOptions {
  readOnly?: boolean;
  profile?: string;
}

async function handleRequest(req: RpcRequest, opts: McpServerOptions) {
  if (req.id === undefined) return;

  try {
    if (req.method === "initialize") {
      send({
        id: req.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "ggl-c", version: getMcpVersion() },
        },
      });
      return;
    }
    if (req.method === "ping") {
      send({ id: req.id, result: {} });
      return;
    }
    if (req.method === "tools/list") {
      send({ id: req.id, result: { tools: TOOLS } });
      return;
    }
    if (req.method === "resources/list") {
      send({ id: req.id, result: { resources: RESOURCES } });
      return;
    }
    if (req.method === "resources/read") {
      const uri = String(req.params?.uri ?? "");
      if (uri === "gxc://config") {
        const cfg = await loadConfig(process.env.GXC_ENV);
        send({
          id: req.id,
          result: {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(cfg, null, 2) }],
          },
        });
        return;
      }
      if (uri === "gxc://auth/status") {
        const status = await getAuthStatus(opts.profile);
        send({
          id: req.id,
          result: {
            contents: [
              { uri, mimeType: "application/json", text: JSON.stringify(status, null, 2) },
            ],
          },
        });
        return;
      }
      if (uri === "gxc://skills/ggl-c") {
        const skillPath = join(dirname(fileURLToPath(import.meta.url)), "..", "skills", "SKILL.md");
        const md = await readFile(skillPath, "utf8");
        send({
          id: req.id,
          result: {
            contents: [{ uri, mimeType: "text/markdown", text: md }],
          },
        });
        return;
      }
      throw new Error(`Unknown resource URI: ${uri}`);
    }
    if (req.method === "tools/call") {
      const name = String(req.params?.name ?? "");
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
      let output: unknown;

      if (name === "gxc_search") {
        output = await searchCommands(String(args.query), {
          service: args.service ? String(args.service) : undefined,
          limit: args.limit ? Number(args.limit) : 10,
        });
      } else if (name === "gxc_schema") {
        const segs = String(args.methodPath)
          .trim()
          .split(/[\s.]+/);
        output = await inspectMethodSchema(
          segs,
          args.depth ? Number(args.depth) : 3,
          args.includeResponse !== false,
        );
      } else if (name === "gxc_call") {
        const baseFlags = { ...((args.params as Record<string, string>) ?? {}) };
        if (args.fields) baseFlags.fields = String(args.fields);
        const callOpts = {
          service: String(args.service),
          segments: (args.segments as string[]) ?? [],
          flags: baseFlags,
          body: args.body,
          dryRun: Boolean(args.dryRun),
          wait: Boolean(args.wait),
          timeoutSec: args.timeoutSec ? Number(args.timeoutSec) : undefined,
          env: args.env ? String(args.env) : undefined,
          profile: opts.profile,
          readOnly: opts.readOnly,
        };
        if (args.pageAll && !callOpts.dryRun) {
          const pages: unknown[] = [];
          let pageToken: string | undefined = baseFlags.pageToken;
          do {
            const page = await executeApiCall({
              ...callOpts,
              flags: pageToken ? { ...baseFlags, pageToken } : baseFlags,
            });
            pages.push(page);
            const next = (page as { nextPageToken?: unknown }).nextPageToken;
            pageToken = typeof next === "string" ? next : undefined;
          } while (pageToken);
          output = pages;
        } else {
          output = await executeApiCall(callOpts);
        }
      } else if (name === "gxc_raw") {
        output = await executeRawCall({
          httpMethod: String(args.httpMethod),
          url: String(args.url),
          fields: args.fields ? String(args.fields) : undefined,
          body: args.body,
          dryRun: Boolean(args.dryRun),
          wait: Boolean(args.wait),
          timeoutSec: args.timeoutSec ? Number(args.timeoutSec) : undefined,
          profile: opts.profile,
          readOnly: opts.readOnly,
        });
      } else if (name === "gxc_gcs") {
        const action = String(args.action);
        const uri = args.uri ? String(args.uri) : "";
        const common = {
          project: args.project ? String(args.project) : undefined,
          profile: opts.profile,
          dryRun: Boolean(args.dryRun),
        };
        if (action === "ls") {
          output = await gcsLs(uri || undefined, {
            ...common,
            fields: args.fields ? String(args.fields) : undefined,
          });
        } else if (action === "stat") {
          output = await gcsStat(uri, common);
        } else if (action === "cat") {
          const catOut = await gcsCat(uri, common);
          output = Buffer.isBuffer(catOut)
            ? { encoding: "base64", data: catOut.toString("base64") }
            : catOut;
        } else if (action === "sign-url") {
          assertWritable(opts.readOnly, "gcs sign-url");
          output = await gcsSignUrl(uri, {
            ...common,
            method: args.method ? String(args.method) : undefined,
            expiresSec: args.expiresSec ? Number(args.expiresSec) : undefined,
            serviceAccount: args.serviceAccount ? String(args.serviceAccount) : undefined,
          });
        } else if (action === "cp") {
          assertWritable(opts.readOnly, "gcs cp");
          output = await gcsCp(uri, String(args.dst), {
            ...common,
            recursive: Boolean(args.recursive),
            resumable: Boolean(args.resumable),
          });
        } else if (action === "rm") {
          assertWritable(opts.readOnly, "gcs rm");
          output = await gcsRm(uri, { ...common, recursive: Boolean(args.recursive) });
        } else if (action === "mb") {
          assertWritable(opts.readOnly, "gcs mb");
          output = await gcsMb(uri, {
            ...common,
            location: args.location ? String(args.location) : undefined,
          });
        } else if (action === "rb") {
          assertWritable(opts.readOnly, "gcs rb");
          output = await gcsRb(uri, common);
        } else {
          throw new Error(`Unknown gcs action: ${action}`);
        }
      } else if (name === "gxc_bq") {
        const action = String(args.action);
        const common = {
          project: args.project ? String(args.project) : undefined,
          profile: opts.profile,
          dryRun: Boolean(args.dryRun),
        };
        if (action === "query" || action === "estimate") {
          output = await bigQueryQuery({
            ...common,
            sql: String(args.sql),
            location: args.location ? String(args.location) : undefined,
            maxResults: args.maxResults ? Number(args.maxResults) : undefined,
            estimate: action === "estimate",
          });
        } else if (action === "datasets") {
          output = await bigQueryDatasets(common);
        } else if (action === "tables") {
          output = await bigQueryTables({ ...common, dataset: String(args.dataset) });
        } else if (action === "schema") {
          output = await bigQuerySchema({ ...common, datasetTable: String(args.datasetTable) });
        } else {
          throw new Error(`Unknown bq action: ${action}`);
        }
      } else if (name === "gxc_secret") {
        const action = String(args.action);
        const common = {
          project: args.project ? String(args.project) : undefined,
          profile: opts.profile,
          dryRun: Boolean(args.dryRun),
        };
        if (action === "list") {
          output = await secretList(common);
        } else if (action === "versions") {
          output = await secretVersions({ ...common, name: String(args.name) });
        } else if (action === "get") {
          output = await secretGet({
            ...common,
            name: String(args.name),
            version: args.version ? String(args.version) : undefined,
          });
        } else if (action === "set") {
          assertWritable(opts.readOnly, "secret set");
          output = await secretSet({
            ...common,
            name: String(args.name),
            value: String(args.value),
          });
        } else if (action === "delete") {
          assertWritable(opts.readOnly, "secret delete");
          output = await secretDelete({ ...common, name: String(args.name) });
        } else {
          throw new Error(`Unknown secret action: ${action}`);
        }
      } else if (name === "gxc_workspace") {
        const action = String(args.action);
        const common = { profile: opts.profile, dryRun: Boolean(args.dryRun) };
        if (action === "gmail.list") {
          output = await gmailList({
            ...common,
            query: args.query ? String(args.query) : undefined,
            maxResults: args.maxResults ? Number(args.maxResults) : undefined,
          });
        } else if (action === "gmail.read") {
          output = await gmailRead({ ...common, messageId: String(args.messageId) });
        } else if (action === "gmail.send") {
          assertWritable(opts.readOnly, "gmail.send");
          output = await sendGmailMessage({
            ...common,
            to: String(args.to),
            subject: String(args.subject),
            body: String(args.body),
            cc: args.cc ? String(args.cc) : undefined,
            bcc: args.bcc ? String(args.bcc) : undefined,
          });
        } else if (action === "drive.ls") {
          output = await driveLs({
            ...common,
            query: args.query ? String(args.query) : undefined,
            folderId: args.folderId ? String(args.folderId) : undefined,
            maxResults: args.maxResults ? Number(args.maxResults) : undefined,
          });
        } else if (action === "drive.upload") {
          assertWritable(opts.readOnly, "drive.upload");
          output = await uploadDriveFile({
            ...common,
            filePath: String(args.filePath),
            name: args.name ? String(args.name) : undefined,
            folderId: args.folderId ? String(args.folderId) : undefined,
          });
        } else if (action === "drive.export") {
          assertWritable(opts.readOnly, "drive.export");
          output = await exportDriveFile({
            ...common,
            fileId: String(args.fileId),
            mimeType: String(args.mimeType),
            outPath: String(args.outPath),
          });
        } else if (action === "drive.download") {
          assertWritable(opts.readOnly, "drive.download");
          output = await driveDownload({
            ...common,
            fileId: String(args.fileId),
            outPath: String(args.outPath),
          });
        } else if (action === "sheets.get") {
          output = await sheetsGet({
            ...common,
            spreadsheetId: String(args.spreadsheetId),
            range: String(args.range),
          });
        } else if (action === "sheets.append") {
          assertWritable(opts.readOnly, "sheets.append");
          output = await sheetsAppend({
            ...common,
            spreadsheetId: String(args.spreadsheetId),
            range: String(args.range),
            values: (args.values as unknown[][]) ?? [],
          });
        } else if (action === "calendar.list") {
          output = await calendarList({
            ...common,
            calendarId: args.calendarId ? String(args.calendarId) : undefined,
            days: args.days ? Number(args.days) : undefined,
            maxResults: args.maxResults ? Number(args.maxResults) : undefined,
          });
        } else {
          throw new Error(`Unknown workspace action: ${action}`);
        }
      } else if (name === "gxc_firebase") {
        const action = String(args.action);
        const common = {
          project: args.project ? String(args.project) : undefined,
          database: args.database ? String(args.database) : undefined,
          profile: opts.profile,
          dryRun: Boolean(args.dryRun),
        };
        if (action === "firestore.get") {
          output = await firestoreGet({ ...common, docPath: String(args.docPath) });
        } else if (action === "firestore.list") {
          output = await firestoreList({
            ...common,
            collectionPath: String(args.collectionPath),
            pageSize: args.limit ? Number(args.limit) : undefined,
          });
        } else if (action === "firestore.query") {
          output = await firestoreQuery({
            ...common,
            collectionPath: String(args.collectionPath),
            where: args.where as string[] | undefined,
            orderBy: args.orderBy ? String(args.orderBy) : undefined,
            limit: args.limit ? Number(args.limit) : undefined,
          });
        } else if (action === "firestore.set") {
          assertWritable(opts.readOnly, "firestore.set");
          output = await firestoreSet({
            ...common,
            docPath: String(args.docPath),
            data: (args.data as Record<string, unknown>) ?? {},
          });
        } else if (action === "firestore.delete") {
          assertWritable(opts.readOnly, "firestore.delete");
          output = await firestoreDelete({ ...common, docPath: String(args.docPath) });
        } else if (action === "fcm.send") {
          assertWritable(opts.readOnly, "fcm.send");
          output = await fcmSend({
            project: common.project,
            profile: opts.profile,
            dryRun: common.dryRun,
            token: args.token ? String(args.token) : undefined,
            topic: args.topic ? String(args.topic) : undefined,
            title: String(args.title),
            body: String(args.body),
          });
        } else {
          throw new Error(`Unknown firebase action: ${action}`);
        }
      } else {
        throw new Error(`Unknown tool: ${name}`);
      }

      const maxBytes = args.maxBytes ? Number(args.maxBytes) : undefined;
      send({
        id: req.id,
        result: { content: [{ type: "text", text: truncateResult(output, maxBytes) }] },
      });
      return;
    }

    send({ id: req.id, error: { code: -32601, message: `Method not found: ${req.method}` } });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (req.method === "tools/call") {
      send({
        id: req.id,
        result: { isError: true, content: [{ type: "text", text: message }] },
      });
    } else {
      send({ id: req.id, error: { code: -32000, message } });
    }
  }
}

export async function runMcpServer(opts: McpServerOptions = {}) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      await handleRequest(JSON.parse(line) as RpcRequest, opts);
    } catch (err) {
      process.stderr.write(`Invalid JSON-RPC message: ${String(err)}\n`);
    }
  }
}
