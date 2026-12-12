import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { executeApiCall, executeRawCall } from "./executor.js";
import { inspectMethodSchema } from "./schema.js";
import { searchCommands } from "./search.js";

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
      "Inspect required parameters and compact request body schema for a Google Cloud API method.",
    inputSchema: {
      type: "object",
      properties: {
        methodPath: {
          type: "string",
          description: "Dot or space path, e.g. 'run.projects.locations.services.create'",
        },
        depth: { type: "number", description: "Max schema expansion depth (default 3)" },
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
        body: { type: "object", description: "Optional JSON request body" },
        dryRun: { type: "boolean", description: "Preview HTTP request without executing" },
        wait: { type: "boolean", description: "Wait for Long-Running Operation completion" },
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
        url: { type: "string", description: "Full HTTPS endpoint URL" },
        fields: { type: "string", description: "Optional partial response fields" },
        body: { type: "object", description: "Optional JSON request body" },
        dryRun: { type: "boolean", description: "Preview HTTP request without executing" },
        wait: { type: "boolean", description: "Wait for Long-Running Operation completion" },
      },
      required: ["httpMethod", "url"],
    },
  },
];

function send(msg: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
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
          capabilities: { tools: {} },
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
        output = await inspectMethodSchema(segs, args.depth ? Number(args.depth) : 3);
      } else if (name === "gxc_call") {
        output = await executeApiCall({
          service: String(args.service),
          segments: (args.segments as string[]) ?? [],
          flags: (args.params as Record<string, string>) ?? {},
          body: args.body,
          dryRun: Boolean(args.dryRun),
          wait: Boolean(args.wait),
          env: args.env ? String(args.env) : undefined,
          profile: opts.profile,
          readOnly: opts.readOnly,
        });
      } else if (name === "gxc_raw") {
        output = await executeRawCall({
          httpMethod: String(args.httpMethod),
          url: String(args.url),
          fields: args.fields ? String(args.fields) : undefined,
          body: args.body,
          dryRun: Boolean(args.dryRun),
          wait: Boolean(args.wait),
          profile: opts.profile,
          readOnly: opts.readOnly,
        });
      } else {
        throw new Error(`Unknown tool: ${name}`);
      }

      send({
        id: req.id,
        result: { content: [{ type: "text", text: JSON.stringify(output) }] },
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
