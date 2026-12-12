import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";

describe("MCP server E2E (--read-only)", () => {
  it("handles initialize, tools/list, resources/list, resources/read, and read-only enforcement", async () => {
    const child = spawn(process.execPath, ["dist/cli.js", "mcp", "--read-only"], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rl = createInterface({ input: child.stdout });
    const pending = new Map();
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    });

    let nextId = 1;
    const rpc = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 5000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });

    try {
      const initRes = await rpc("initialize");
      assert.equal(initRes.result.serverInfo.name, "ggl-c");
      assert.ok(initRes.result.capabilities.resources);

      const toolsRes = await rpc("tools/list");
      const toolNames = toolsRes.result.tools.map((t) => t.name);
      assert.ok(toolNames.includes("gxc_gcs"));
      assert.ok(toolNames.includes("gxc_bq"));
      assert.ok(toolNames.includes("gxc_secret"));
      assert.ok(toolNames.includes("gxc_workspace"));
      assert.ok(toolNames.includes("gxc_firebase"));

      const resList = await rpc("resources/list");
      assert.ok(resList.result.resources.some((r) => r.uri === "gxc://skills/ggl-c"));

      const skillRes = await rpc("resources/read", { uri: "gxc://skills/ggl-c" });
      assert.match(skillRes.result.contents[0].text, /Using ggl-c/);

      const blockedSecret = await rpc("tools/call", {
        name: "gxc_secret",
        arguments: { action: "set", name: "k", value: "v", project: "p" },
      });
      assert.equal(blockedSecret.result.isError, true);
      assert.match(blockedSecret.result.content[0].text, /Blocked by --read-only mode/);

      const bqDryRun = await rpc("tools/call", {
        name: "gxc_bq",
        arguments: { action: "estimate", sql: "SELECT 1", project: "demo", dryRun: true },
      });
      assert.equal(bqDryRun.result.isError, undefined);
      const parsed = JSON.parse(bqDryRun.result.content[0].text);
      assert.equal(parsed.dryRun, true);
      assert.equal(parsed.body.dryRun, true);
    } finally {
      rl.close();
      child.kill();
    }
  });
});
