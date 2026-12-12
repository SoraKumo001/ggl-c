import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";
import { resolveScopes } from "../dist/auth.js";
import { flattenBigQueryRows } from "../dist/bigquery.js";
import { parseArgs, sliceUtf8ByBytes } from "../dist/cli.js";
import { generateCompletion } from "../dist/completion.js";
import { applyDefaultParams } from "../dist/config.js";
import { buildRequestUrl, parseServiceSpec } from "../dist/discovery.js";
import { runDoctor } from "../dist/doctor.js";
import { formatApiError } from "../dist/errors.js";
import { executeApiCall, executeRawCall } from "../dist/executor.js";
import { buildStructuredQuery, fromFirestoreFields, toFirestoreFields } from "../dist/firebase.js";
import { formatOutput } from "../dist/format.js";
import { gcsCp, parseGsUri, resolveSafeLocalPath, signV4Url } from "../dist/gcs.js";
import { fetchWithRetry } from "../dist/http.js";
import { isPendingOperation } from "../dist/lro.js";
import { getBrowserLaunchCommand, openConsolePage } from "../dist/open.js";
import { searchCommands } from "../dist/search.js";
import { decodeSecretPayload, encodeSecretPayload } from "../dist/secret.js";
import { decodeGmailBody, encodeRfc2822Message, resolveExportMime } from "../dist/workspace.js";

describe("discovery helpers", () => {
  it("parses service specs with and without version", () => {
    assert.deepEqual(parseServiceSpec("run"), { name: "run", label: "run" });
    assert.deepEqual(parseServiceSpec("iam@v1"), { name: "iam", version: "v1", label: "iam@v1" });
  });

  it("expands RFC 6570 path templates, query params, and fields", () => {
    const doc = {
      name: "run",
      version: "v2",
      rootUrl: "https://run.googleapis.com/",
      servicePath: "",
    };
    const method = {
      id: "run.projects.locations.services.list",
      path: "v2/{+parent}/services",
      httpMethod: "GET",
      parameters: {
        parent: { location: "path", required: true },
        pageSize: { location: "query" },
      },
    };
    const url = buildRequestUrl(doc, method, {
      parent: "projects/demo/locations/asia-northeast1",
      pageSize: "5",
      fields: "services(name)",
    });
    assert.equal(
      url,
      "https://run.googleapis.com/v2/projects/demo/locations/asia-northeast1/services?pageSize=5&fields=services%28name%29",
    );
  });
});

describe("config defaults", () => {
  it("auto-fills parent with project and location when path expects locations", () => {
    const method = {
      id: "run.projects.locations.services.list",
      path: "v2/{+parent}/services",
      httpMethod: "GET",
      parameters: { parent: { location: "path", required: true } },
    };
    const merged = applyDefaultParams(method, {}, { project: "p1", location: "asia-northeast1" });
    assert.equal(merged.parent, "projects/p1/locations/asia-northeast1");
  });
});

describe("error formatting", () => {
  it("adds enable-service hint for 403 SERVICE_DISABLED", () => {
    const out = formatApiError(403, {
      error: {
        details: [
          {
            reason: "SERVICE_DISABLED",
            metadata: { service: "searchconsole.googleapis.com", consumer: "projects/my-proj" },
          },
        ],
      },
    });
    assert.match(
      out.hint ?? "",
      /ggl-c serviceusage services enable --name projects\/my-proj\/services\/searchconsole\.googleapis\.com --wait/,
    );
  });

  it("adds login hint for 401", () => {
    const out = formatApiError(401, { error: { message: "Unauthorized" } });
    assert.match(out.hint ?? "", /ggl-c auth login/);
  });
});

describe("LRO detection", () => {
  it("detects pending AIP-151 and Compute operations", () => {
    assert.equal(
      isPendingOperation({ name: "projects/p/locations/l/operations/123", done: false }),
      true,
    );
    assert.equal(
      isPendingOperation({ name: "projects/p/locations/l/operations/123", done: true }),
      false,
    );
    assert.equal(
      isPendingOperation({ kind: "compute#operation", selfLink: "https://x", status: "RUNNING" }),
      true,
    );
    assert.equal(
      isPendingOperation({ kind: "compute#operation", selfLink: "https://x", status: "DONE" }),
      false,
    );
  });
});

describe("read-only & quota project in raw executor", () => {
  it("blocks mutating requests in readOnly mode", async () => {
    await assert.rejects(
      executeRawCall({
        httpMethod: "POST",
        url: "https://example.googleapis.com/v1/items",
        readOnly: true,
      }),
      /Blocked by --read-only mode/,
    );
  });

  it("includes X-Goog-User-Project in dryRun headers when quotaProject is set", async () => {
    const res = await executeRawCall({
      httpMethod: "GET",
      url: "https://example.googleapis.com/v1/items",
      quotaProject: "my-quota-proj",
      dryRun: true,
    });
    assert.equal(res.headers["X-Goog-User-Project"], "my-quota-proj");
  });
});

describe("fetchWithRetry", () => {
  it("retries 429 responses and succeeds on retry", async () => {
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      if (calls === 1) {
        return new Response("rate limited", { status: 429, headers: { "retry-after": "0" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    try {
      const res = await fetchWithRetry(
        "https://example.googleapis.com/test",
        { method: "GET" },
        { baseDelayMs: 1 },
      );
      assert.equal(res.status, 200);
      assert.equal(calls, 2);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("openConsolePage", () => {
  it("builds oauth URL with project when printOnly is true", async () => {
    const res = await openConsolePage("oauth", { project: "demo-proj", printOnly: true });
    assert.equal(res.opened, false);
    assert.equal(res.url, "https://console.cloud.google.com/auth/overview?project=demo-proj");
  });

  it("uses rundll32 on win32 so & in OAuth URLs is not split by cmd.exe", () => {
    const oauthUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=123&redirect_uri=http%3A%2F%2F127.0.0.1%3A9999%2Fcallback&response_type=code";
    assert.deepEqual(getBrowserLaunchCommand(oauthUrl, "win32"), {
      command: "rundll32",
      args: ["url.dll,FileProtocolHandler", oauthUrl],
    });
    assert.deepEqual(getBrowserLaunchCommand(oauthUrl, "darwin"), {
      command: "open",
      args: [oauthUrl],
    });
    assert.deepEqual(getBrowserLaunchCommand(oauthUrl, "linux"), {
      command: "xdg-open",
      args: [oauthUrl],
    });
  });
});

describe("workspace helpers & scope bundles", () => {
  it("resolves combined scope bundles without duplicates", () => {
    const scopes = resolveScopes({ bundle: "gcp,workspace-readonly" });
    assert.ok(scopes.includes("https://www.googleapis.com/auth/cloud-platform"));
    assert.ok(scopes.includes("https://www.googleapis.com/auth/gmail.readonly"));
    assert.ok(scopes.includes("https://www.googleapis.com/auth/drive.readonly"));
  });

  it("encodes UTF-8 Japanese Gmail subject with RFC 2047 and base64url", () => {
    const raw = encodeRfc2822Message({
      to: "alice@example.com",
      subject: "テスト件名",
      body: "本文テスト",
    });
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    assert.match(decoded, /To: alice@example\.com/);
    assert.match(decoded, /Subject: =\?UTF-8\?B\?/);
    assert.match(decoded, /Content-Type: text\/plain; charset="UTF-8"/);
  });

  it("maps short export formats to Google MIME types", () => {
    assert.equal(resolveExportMime("pdf"), "application/pdf");
    assert.equal(resolveExportMime("md"), "text/markdown");
    assert.equal(
      resolveExportMime("xlsx"),
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
  });
});

describe("firebase helpers", () => {
  it("round-trips nested JSON through Firestore Value encoding", () => {
    const input = {
      name: "Alice",
      age: 30,
      score: 9.5,
      active: true,
      tags: ["dev", "gcp"],
      meta: { role: "admin", empty: null },
    };
    const fields = toFirestoreFields(input);
    assert.deepEqual(fields.name, { stringValue: "Alice" });
    assert.deepEqual(fields.age, { integerValue: "30" });
    assert.deepEqual(fields.score, { doubleValue: 9.5 });
    assert.deepEqual(fromFirestoreFields(fields), input);
  });

  it("builds Firebase Console URL with project", async () => {
    const res = await openConsolePage("firebase", { project: "my-fb-app", printOnly: true });
    assert.equal(res.url, "https://console.firebase.google.com/project/my-fb-app/overview");
  });
});

describe("gcs helpers", () => {
  it("parses gs:// URIs with and without object path", () => {
    assert.deepEqual(parseGsUri("gs://my-bucket"), { bucket: "my-bucket", object: "" });
    assert.deepEqual(parseGsUri("gs://my-bucket/a/b/c.png"), {
      bucket: "my-bucket",
      object: "a/b/c.png",
    });
  });

  it("previews resumable upload in dryRun mode", async () => {
    const res = await gcsCp("package.json", "gs://my-bucket/meta/", {
      resumable: true,
      dryRun: true,
    });
    assert.equal(res.dryRun, true);
    assert.equal(res.uploadType, "resumable");
    assert.match(res.url, /uploadType=resumable&name=meta%2Fpackage\.json/);
  });
});

describe("secret, bigquery, and format helpers", () => {
  it("encodes and decodes UTF-8 secret payloads", () => {
    const b64 = encodeSecretPayload("秘密のキー123");
    assert.equal(decodeSecretPayload(b64), "秘密のキー123");
  });

  it("flattens BigQuery rows with typed values", () => {
    const rows = flattenBigQueryRows({
      schema: {
        fields: [
          { name: "id", type: "INT64" },
          { name: "name", type: "STRING" },
          { name: "active", type: "BOOL" },
        ],
      },
      rows: [{ f: [{ v: "42" }, { v: "Alice" }, { v: "true" }] }],
    });
    assert.deepEqual(rows, [{ id: 42, name: "Alice", active: true }]);
  });

  it("formats array of objects as table and csv", () => {
    const data = [
      { name: "a", count: 1 },
      { name: "b,c", count: 2 },
    ];
    assert.equal(formatOutput(data, "csv", false), 'name,count\na,1\n"b,c",2');
    assert.match(formatOutput(data, "table", false), /name\s+count\n-+\s+-+\na\s+1/);
  });
});

describe("regression fixes", () => {
  it("blocks non-https and non-googleapis.com URLs in executeRawCall", async () => {
    await assert.rejects(
      executeRawCall({
        httpMethod: "GET",
        url: "http://storage.googleapis.com/v1/b/bucket",
        dryRun: true,
      }),
      /only https:\/\/ URLs are allowed/,
    );
    await assert.rejects(
      executeRawCall({
        httpMethod: "GET",
        url: "https://evil.example.com/steal-token",
        dryRun: true,
      }),
      /not a \*\.googleapis\.com domain/,
    );
  });

  it("blocks download/upload in readOnly mode even for GET methods", async () => {
    await assert.rejects(
      executeApiCall({
        service: "storage",
        segments: ["objects", "get"],
        flags: { bucket: "b", object: "o", download: "./out.bin" },
        readOnly: true,
        dryRun: true,
      }),
      /Blocked by --read-only mode: file upload and download are disabled/,
    );
  });

  it("prevents GCS recursive download path traversal", () => {
    assert.throws(
      () => resolveSafeLocalPath("/tmp/out", "../../etc/passwd"),
      /Unsafe GCS object path/,
    );
    assert.ok(resolveSafeLocalPath("/tmp/out", "sub/file.txt").endsWith("file.txt"));
  });

  it("detects serviceusage and sqladmin LRO operations", () => {
    assert.equal(isPendingOperation({ name: "operations/acf.123", done: false }), true);
    assert.equal(
      isPendingOperation({ kind: "sql#operation", selfLink: "https://x", status: "RUNNING" }),
      true,
    );
    assert.equal(
      isPendingOperation({ kind: "sql#operation", selfLink: "https://x", status: "DONE" }),
      false,
    );
  });

  it("does not retry 503 on non-idempotent POST requests", async () => {
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return new Response("unavailable", { status: 503 });
    };
    try {
      const res = await fetchWithRetry(
        "https://example.googleapis.com/send",
        { method: "POST" },
        { baseDelayMs: 1 },
      );
      assert.equal(res.status, 503);
      assert.equal(calls, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("parses boolean flags before positional arguments without consuming them", () => {
    const parsed = parseArgs(["gcs", "cp", "--dry-run", "package.json", "gs://my-bucket/"]);
    assert.deepEqual(parsed.positional, ["gcs", "cp", "package.json", "gs://my-bucket/"]);
    assert.equal(parsed.boolFlags.has("dry-run"), true);
    assert.equal(parsed.flags["dry-run"], undefined);
  });

  it("truncates UTF-8 strings by byte count without splitting characters", () => {
    const s = "あいうえお"; // 15 bytes in UTF-8
    const sliced = sliceUtf8ByBytes(s, 7);
    assert.equal(sliced, "あい");
    assert.ok(Buffer.byteLength(sliced, "utf8") <= 7);
  });

  it("handles empty or quote-only search queries safely", async () => {
    assert.deepEqual(await searchCommands('""'), []);
    assert.deepEqual(await searchCommands("   "), []);
  });

  it("preserves >MAX_SAFE_INTEGER INT64 values as strings in BigQuery and Firestore", () => {
    const bigIntStr = "9007199254740993";
    const bqRows = flattenBigQueryRows({
      schema: { fields: [{ name: "id", type: "INT64" }] },
      rows: [{ f: [{ v: bigIntStr }] }],
    });
    assert.equal(bqRows[0].id, bigIntStr);
    assert.deepEqual(fromFirestoreFields({ id: { integerValue: bigIntStr } }), { id: bigIntStr });
  });

  it("sanitizes Gmail headers and wraps base64 body lines", () => {
    const raw = encodeRfc2822Message({
      to: "alice@example.com\r\nBcc: attacker@example.com",
      subject: "Hello\r\nX-Injected: yes",
      body: "a".repeat(200),
    });
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    const [headerPart, bodyPart] = decoded.split("\r\n\r\n");
    assert.ok(!headerPart.includes("\nX-Injected:"));
    assert.ok(bodyPart.split("\r\n").every((line) => line.length <= 76));
  });

  it("includes contacts and forms scopes in workspace-readonly bundle", () => {
    const scopes = resolveScopes({ bundle: "workspace-readonly" });
    assert.ok(scopes.includes("https://www.googleapis.com/auth/contacts.readonly"));
    assert.ok(scopes.includes("https://www.googleapis.com/auth/forms.body.readonly"));
  });
});

describe("v0.2.0 features", () => {
  it("generates GCS V4 signed URLs with RSA-SHA256", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const res = await signV4Url({
      bucket: "my-bucket",
      object: "dir/hello world.txt",
      expiresSec: 600,
      clientEmail: "sa@proj.iam.gserviceaccount.com",
      now: new Date("2026-01-01T00:00:00Z"),
      signFn: async (str) => {
        const { createSign } = await import("node:crypto");
        const s = createSign("RSA-SHA256");
        s.update(str, "utf8");
        return s.sign(pem, "hex");
      },
    });
    assert.match(
      res.url,
      /^https:\/\/storage\.googleapis\.com\/my-bucket\/dir\/hello%20world\.txt\?/,
    );
    assert.match(res.url, /X-Goog-Algorithm=GOOG4-RSA-SHA256/);
    assert.match(res.url, /X-Goog-Expires=600/);
    assert.match(res.url, /X-Goog-Signature=[0-9a-f]{512}/);
  });

  it("decodes multipart Gmail message preferring text/plain", () => {
    const body = decodeGmailBody({
      mimeType: "multipart/alternative",
      parts: [
        {
          mimeType: "text/html",
          body: { data: Buffer.from("<p>HTML</p>", "utf8").toString("base64url") },
        },
        {
          mimeType: "text/plain",
          body: { data: Buffer.from("プレーン本文", "utf8").toString("base64url") },
        },
      ],
    });
    assert.equal(body, "プレーン本文");
  });

  it("builds Firestore StructuredQuery from multiple where clauses", () => {
    const q = buildStructuredQuery({
      collectionId: "users",
      where: ["active==true", "age>=20"],
      orderBy: "age:desc",
      limit: 5,
    });
    assert.deepEqual(q.from, [{ collectionId: "users" }]);
    assert.equal(q.limit, 5);
    assert.equal(q.where.compositeFilter.op, "AND");
    assert.equal(q.where.compositeFilter.filters.length, 2);
    assert.deepEqual(q.where.compositeFilter.filters[1].fieldFilter.value, { integerValue: "20" });
    assert.deepEqual(q.orderBy, [{ field: { fieldPath: "age" }, direction: "DESCENDING" }]);
  });

  it("generates shell completion scripts and rejects unknown shells", () => {
    assert.match(generateCompletion("bash"), /complete -F _ggl_c_completions ggl-c/);
    assert.match(generateCompletion("zsh"), /#compdef ggl-c/);
    assert.match(generateCompletion("fish"), /complete -c ggl-c/);
    assert.match(generateCompletion("powershell"), /Register-ArgumentCompleter/);
    assert.throws(() => generateCompletion("tcsh"), /Unsupported shell/);
  });

  it("runs doctor diagnostics", async () => {
    const info = await runDoctor();
    assert.equal(info.node.version, process.version);
    assert.ok(typeof info.cache.cachedDiscoveryFiles === "number");
  });

  it("enforces HTTP timeoutMs in fetchWithRetry", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (_url, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal.reason));
      });
    try {
      await assert.rejects(
        fetchWithRetry(
          "https://example.googleapis.com/slow",
          { method: "POST" },
          { timeoutMs: 20, maxRetries: 0 },
        ),
        (err) => err?.name === "TimeoutError" || err?.name === "AbortError",
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
