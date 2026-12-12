import { createHash, createSign } from "node:crypto";
import { mkdir, open, readdir, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { getAccessToken, getServiceAccountKey } from "./auth.js";
import { loadConfig } from "./config.js";
import { formatApiError } from "./errors.js";
import { executeApiCall } from "./executor.js";
import { fetchWithRetry } from "./http.js";
import { guessMime } from "./media.js";

const RESUMABLE_THRESHOLD_BYTES = 8 * 1024 * 1024; // 8 MiB
const CHUNK_SIZE_BYTES = 8 * 1024 * 1024; // multiple of 256 KiB

export interface GsUri {
  bucket: string;
  object: string;
}

export function isGsUri(value: string): boolean {
  return value.startsWith("gs://");
}

export function parseGsUri(uri: string): GsUri {
  if (!isGsUri(uri)) {
    throw new Error(`Expected gs:// URI, got "${uri}"`);
  }
  const withoutScheme = uri.slice(5);
  const slashIdx = withoutScheme.indexOf("/");
  if (slashIdx === -1) {
    if (!withoutScheme) throw new Error(`Missing bucket name in "${uri}"`);
    return { bucket: withoutScheme, object: "" };
  }
  const bucket = withoutScheme.slice(0, slashIdx);
  const object = withoutScheme.slice(slashIdx + 1);
  if (!bucket) throw new Error(`Missing bucket name in "${uri}"`);
  return { bucket, object };
}

export interface GcsCommonOpts {
  project?: string;
  env?: string;
  profile?: string;
  impersonateServiceAccount?: string;
  quotaProject?: string;
  noQuotaProject?: boolean;
  dryRun?: boolean;
}

export async function gcsLs(
  uri: string | undefined,
  opts: GcsCommonOpts & { fields?: string; pageToken?: string } = {},
) {
  if (!uri || uri === "gs://") {
    const config = await loadConfig(opts.env ?? process.env.GXC_ENV);
    const project = opts.project ?? config.project;
    if (!project) throw new Error("Project ID is required to list buckets. Pass --project <id>.");
    return executeApiCall({
      service: "storage",
      segments: ["buckets", "list"],
      flags: {
        project,
        ...(opts.fields ? { fields: opts.fields } : {}),
        ...(opts.pageToken ? { pageToken: opts.pageToken } : {}),
      },
      ...opts,
    });
  }

  const { bucket, object } = parseGsUri(uri);
  return executeApiCall({
    service: "storage",
    segments: ["objects", "list"],
    flags: {
      bucket,
      ...(object ? { prefix: object } : {}),
      ...(opts.fields ? { fields: opts.fields } : {}),
      ...(opts.pageToken ? { pageToken: opts.pageToken } : {}),
    },
    ...opts,
  });
}

export async function gcsStat(uri: string, opts: GcsCommonOpts = {}) {
  const { bucket, object } = parseGsUri(uri);
  if (!object) {
    return executeApiCall({
      service: "storage",
      segments: ["buckets", "get"],
      flags: { bucket },
      ...opts,
    });
  }
  return executeApiCall({
    service: "storage",
    segments: ["objects", "get"],
    flags: { bucket, object },
    ...opts,
  });
}

export async function gcsMb(uri: string, opts: GcsCommonOpts & { location?: string } = {}) {
  const { bucket } = parseGsUri(uri);
  const config = await loadConfig(opts.env ?? process.env.GXC_ENV);
  const project = opts.project ?? config.project;
  if (!project) throw new Error("Project ID is required to create a bucket. Pass --project <id>.");
  const location = opts.location ?? config.location;
  return executeApiCall({
    service: "storage",
    segments: ["buckets", "insert"],
    flags: { project },
    body: {
      name: bucket,
      ...(location ? { location } : {}),
    },
    ...opts,
  });
}

export async function gcsRb(uri: string, opts: GcsCommonOpts = {}) {
  const { bucket, object } = parseGsUri(uri);
  if (object) {
    throw new Error(`Bucket URI expected (gs://<bucket>), got "${uri}"`);
  }
  return executeApiCall({
    service: "storage",
    segments: ["buckets", "delete"],
    flags: { bucket },
    ...opts,
  });
}

export async function gcsRm(
  uri: string,
  opts: GcsCommonOpts & { recursive?: boolean; concurrency?: number } = {},
) {
  const { bucket, object } = parseGsUri(uri);
  if (opts.recursive) {
    const srcPrefix = object ? (object.endsWith("/") ? object : `${object}/`) : "";
    const listUri = `gs://${bucket}/${srcPrefix}`;
    const items = await listAllObjects(listUri, opts);
    if (opts.dryRun) {
      return {
        dryRun: true,
        action: "delete",
        count: items.length,
        targets: items.map((i) => `gs://${bucket}/${i.name}`),
      };
    }
    return runPool(items, opts.concurrency ?? 4, async (item) =>
      executeApiCall({
        service: "storage",
        segments: ["objects", "delete"],
        flags: { bucket, object: item.name },
        ...opts,
      }),
    );
  }
  if (!object) throw new Error(`Object path is required for rm: "${uri}" (or pass --recursive)`);
  return executeApiCall({
    service: "storage",
    segments: ["objects", "delete"],
    flags: { bucket, object },
    ...opts,
  });
}

function encodeRfc3986Path(path: string): string {
  return path
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export async function signV4Url(opts: {
  bucket: string;
  object: string;
  method?: string;
  expiresSec?: number;
  clientEmail: string;
  signFn: (stringToSign: string) => Promise<string> | string;
  now?: Date;
}): Promise<{ url: string; method: string; expiresAt: string; clientEmail: string }> {
  const method = (opts.method ?? "GET").toUpperCase();
  const expiresSec = opts.expiresSec ?? 3600;
  if (expiresSec < 1 || expiresSec > 604_800) {
    throw new Error("Signed URL expiration (--expires) must be between 1 and 604800 seconds.");
  }

  const now = opts.now ?? new Date();
  const datestamp = now.toISOString().slice(0, 10).replace(/-/g, "");
  const timestamp = `${datestamp}T${now.toISOString().slice(11, 19).replace(/:/g, "")}Z`;
  const credentialScope = `${datestamp}/auto/storage/goog4_request`;
  const credential = `${opts.clientEmail}/${credentialScope}`;

  const canonicalUri = `/${encodeURIComponent(opts.bucket)}/${encodeRfc3986Path(opts.object)}`;
  const queryParams: Array<[string, string]> = [
    ["X-Goog-Algorithm", "GOOG4-RSA-SHA256"],
    ["X-Goog-Credential", credential],
    ["X-Goog-Date", timestamp],
    ["X-Goog-Expires", String(expiresSec)],
    ["X-Goog-SignedHeaders", "host"],
  ];
  queryParams.sort((a, b) => a[0].localeCompare(b[0]));
  const canonicalQuery = queryParams
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    "host:storage.googleapis.com",
    "",
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const hashedCanonicalRequest = createHash("sha256")
    .update(canonicalRequest, "utf8")
    .digest("hex");
  const stringToSign = [
    "GOOG4-RSA-SHA256",
    timestamp,
    credentialScope,
    hashedCanonicalRequest,
  ].join("\n");

  const signature = await opts.signFn(stringToSign);
  const url = `https://storage.googleapis.com${canonicalUri}?${canonicalQuery}&X-Goog-Signature=${signature}`;
  return {
    url,
    method,
    expiresAt: new Date(now.getTime() + expiresSec * 1000).toISOString(),
    clientEmail: opts.clientEmail,
  };
}

export async function gcsSignUrl(
  uri: string,
  opts: GcsCommonOpts & { method?: string; expiresSec?: number; serviceAccount?: string } = {},
) {
  const { bucket, object } = parseGsUri(uri);
  if (!object) throw new Error(`Object path is required for sign-url: "${uri}"`);

  const saKey = await getServiceAccountKey(opts.profile);
  if (saKey && !opts.serviceAccount && !opts.impersonateServiceAccount) {
    return signV4Url({
      bucket,
      object,
      method: opts.method,
      expiresSec: opts.expiresSec,
      clientEmail: saKey.clientEmail,
      signFn: (str) => {
        const signer = createSign("RSA-SHA256");
        signer.update(str, "utf8");
        return signer.sign(saKey.privateKey, "hex");
      },
    });
  }

  const targetSa = opts.serviceAccount ?? opts.impersonateServiceAccount;
  if (!targetSa) {
    throw new Error(
      "Signed URL requires a service_account profile or --service-account <email> (for IAM signBlob).",
    );
  }

  const token = await getAccessToken(opts.profile);
  return signV4Url({
    bucket,
    object,
    method: opts.method,
    expiresSec: opts.expiresSec,
    clientEmail: targetSa,
    signFn: async (str) => {
      const signUrl = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(targetSa)}:signBlob`;
      const res = await fetchWithRetry(signUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ payload: Buffer.from(str, "utf8").toString("base64") }),
      });
      const json = (await res.json()) as { signedBlob?: string; error?: unknown };
      if (!res.ok || !json.signedBlob) {
        throw new Error(JSON.stringify(formatApiError(res.status, json)));
      }
      return Buffer.from(json.signedBlob, "base64").toString("hex");
    },
  });
}

export async function gcsCat(
  uri: string,
  opts: GcsCommonOpts = {},
): Promise<Buffer | string | Record<string, unknown>> {
  const { bucket, object } = parseGsUri(uri);
  if (!object) throw new Error(`Object path is required for cat: "${uri}"`);
  const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(object)}?alt=media`;

  const config = await loadConfig(opts.env ?? process.env.GXC_ENV);
  const quotaProject = opts.noQuotaProject ? undefined : (opts.quotaProject ?? config.quotaProject);
  const extraHeaders: Record<string, string> = quotaProject
    ? { "X-Goog-User-Project": quotaProject }
    : {};

  if (opts.dryRun) {
    return {
      dryRun: true,
      method: "GET",
      url,
      headers: { Authorization: "Bearer <REDACTED>", ...extraHeaders },
    };
  }

  const token = await getAccessToken(opts.profile);
  const res = await fetchWithRetry(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}`, ...extraHeaders },
  });
  if (!res.ok) {
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* plain text */
    }
    throw new Error(JSON.stringify(formatApiError(res.status, parsed)));
  }
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (
    contentType.startsWith("text/") ||
    contentType.includes("json") ||
    contentType.includes("xml") ||
    contentType.includes("javascript")
  ) {
    return res.text();
  }
  return Buffer.from(await res.arrayBuffer());
}

function parseJsonOrText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function parseRangeEnd(rangeHeader: string | null): number | null {
  if (!rangeHeader) return null;
  const match = /bytes=\d+-(\d+)/.exec(rangeHeader);
  return match ? Number(match[1]) : null;
}

export async function resumableUploadFile(opts: {
  bucket: string;
  object: string;
  filePath: string;
  contentType?: string;
  env?: string;
  profile?: string;
  quotaProject?: string;
  noQuotaProject?: boolean;
  dryRun?: boolean;
}) {
  const info = await stat(opts.filePath);
  const totalBytes = info.size;
  const contentType = guessMime(opts.filePath, opts.contentType);
  const initUrl = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(opts.bucket)}/o?uploadType=resumable&name=${encodeURIComponent(opts.object)}`;

  const config = await loadConfig(opts.env ?? process.env.GXC_ENV);
  const quotaProject = opts.noQuotaProject ? undefined : (opts.quotaProject ?? config.quotaProject);

  if (opts.dryRun) {
    return {
      dryRun: true,
      uploadType: "resumable",
      method: "POST",
      url: initUrl,
      filePath: opts.filePath,
      totalBytes,
      contentType,
      chunkSizeBytes: CHUNK_SIZE_BYTES,
      ...(quotaProject ? { quotaProject } : {}),
    };
  }

  const token = await getAccessToken(opts.profile);
  const initRes = await fetchWithRetry(initUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "X-Upload-Content-Type": contentType,
      "X-Upload-Content-Length": String(totalBytes),
      "Content-Type": "application/json; charset=UTF-8",
      ...(quotaProject ? { "X-Goog-User-Project": quotaProject } : {}),
    },
    body: JSON.stringify({ name: opts.object }),
  });

  if (!initRes.ok) {
    throw new Error(
      JSON.stringify(formatApiError(initRes.status, parseJsonOrText(await initRes.text()))),
    );
  }

  const sessionUri = initRes.headers.get("location");
  if (!sessionUri) {
    throw new Error("Resumable upload initiation did not return a Location header.");
  }

  const fh = await open(opts.filePath, "r");
  try {
    let offset = 0;
    const buf = Buffer.allocUnsafe(Math.min(CHUNK_SIZE_BYTES, Math.max(totalBytes, 1)));

    while (offset < totalBytes || totalBytes === 0) {
      const toRead = Math.min(CHUNK_SIZE_BYTES, totalBytes - offset);
      const { bytesRead } = toRead > 0 ? await fh.read(buf, 0, toRead, offset) : { bytesRead: 0 };
      const chunk = Uint8Array.from(buf.subarray(0, bytesRead));
      const end = offset + bytesRead - 1;
      const contentRange = totalBytes === 0 ? "bytes */0" : `bytes ${offset}-${end}/${totalBytes}`;

      process.stderr.write(
        `Uploading gs://${opts.bucket}/${opts.object}: ${offset + bytesRead}/${totalBytes} bytes\n`,
      );

      const putRes = await fetchWithRetry(sessionUri, {
        method: "PUT",
        headers: {
          "Content-Type": contentType,
          "Content-Range": contentRange,
        },
        body: chunk,
      });

      if (putRes.status === 308) {
        const rangeEnd = parseRangeEnd(putRes.headers.get("range"));
        offset = rangeEnd !== null ? rangeEnd + 1 : offset + bytesRead;
        continue;
      }
      if (!putRes.ok) {
        throw new Error(
          JSON.stringify(formatApiError(putRes.status, parseJsonOrText(await putRes.text()))),
        );
      }
      return JSON.parse(await putRes.text()) as unknown;
    }
  } finally {
    await fh.close();
  }
}

async function walkLocalFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      files.push(...(await walkLocalFiles(full)));
    } else if (e.isFile()) {
      files.push(full);
    }
  }
  return files;
}

async function runPool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const cur = idx++;
      results[cur] = await fn(items[cur]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

async function listAllObjects(
  prefixUri: string,
  opts: GcsCommonOpts,
): Promise<Array<{ name: string }>> {
  const items: Array<{ name: string }> = [];
  let pageToken: string | undefined;
  do {
    const res = (await gcsLs(prefixUri, { ...opts, dryRun: false, pageToken })) as {
      items?: Array<{ name: string }>;
      nextPageToken?: string;
    };
    for (const item of res.items ?? []) {
      if (!item.name.endsWith("/")) items.push(item);
    }
    pageToken = res.nextPageToken;
  } while (pageToken);
  return items;
}

export function resolveSafeLocalPath(baseDir: string, relPath: string): string {
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(resolvedBase, relPath);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(`${resolvedBase}${sep}`)) {
    throw new Error(`Unsafe GCS object path escapes destination directory: "${relPath}"`);
  }
  return resolvedTarget;
}

export async function gcsCp(
  src: string,
  dst: string,
  opts: GcsCommonOpts & { recursive?: boolean; resumable?: boolean; concurrency?: number } = {},
) {
  const srcIsGs = isGsUri(src);
  const dstIsGs = isGsUri(dst);
  const concurrency = opts.concurrency ?? 4;

  // 1. gs:// -> gs:// (server-side copy)
  if (srcIsGs && dstIsGs) {
    const s = parseGsUri(src);
    const d = parseGsUri(dst);
    if (opts.recursive) {
      const srcPrefix = s.object ? (s.object.endsWith("/") ? s.object : `${s.object}/`) : "";
      const listUri = `gs://${s.bucket}/${srcPrefix}`;
      const items = await listAllObjects(listUri, opts);
      const dstPrefix = d.object ? (d.object.endsWith("/") ? d.object : `${d.object}/`) : "";
      return runPool(items, concurrency, async (item) => {
        const rel = srcPrefix ? item.name.slice(srcPrefix.length) : item.name;
        return executeApiCall({
          service: "storage",
          segments: ["objects", "copy"],
          flags: {
            sourceBucket: s.bucket,
            sourceObject: item.name,
            destinationBucket: d.bucket,
            destinationObject: `${dstPrefix}${rel}`,
          },
          ...opts,
        });
      });
    }
    const destObj =
      !d.object || d.object.endsWith("/") ? `${d.object}${basename(s.object)}` : d.object;
    return executeApiCall({
      service: "storage",
      segments: ["objects", "copy"],
      flags: {
        sourceBucket: s.bucket,
        sourceObject: s.object,
        destinationBucket: d.bucket,
        destinationObject: destObj,
      },
      ...opts,
    });
  }

  // 2. Local -> gs:// (upload)
  if (!srcIsGs && dstIsGs) {
    const d = parseGsUri(dst);
    const info = await stat(src);

    if (info.isDirectory()) {
      if (!opts.recursive) {
        throw new Error(`"${src}" is a directory. Pass --recursive to upload directories.`);
      }
      const files = await walkLocalFiles(src);
      const prefix = d.object ? (d.object.endsWith("/") ? d.object : `${d.object}/`) : "";
      return runPool(files, concurrency, async (filePath) => {
        const rel = relative(src, filePath).split(sep).join("/");
        const object = `${prefix}${rel}`;
        const fInfo = await stat(filePath);
        if (opts.resumable || fInfo.size >= RESUMABLE_THRESHOLD_BYTES) {
          return resumableUploadFile({ bucket: d.bucket, object, filePath, ...opts });
        }
        return executeApiCall({
          service: "storage",
          segments: ["objects", "insert"],
          flags: { bucket: d.bucket, name: object, upload: filePath },
          ...opts,
        });
      });
    }

    const object = !d.object || d.object.endsWith("/") ? `${d.object}${basename(src)}` : d.object;
    if (opts.resumable || info.size >= RESUMABLE_THRESHOLD_BYTES) {
      return resumableUploadFile({ bucket: d.bucket, object, filePath: src, ...opts });
    }
    return executeApiCall({
      service: "storage",
      segments: ["objects", "insert"],
      flags: { bucket: d.bucket, name: object, upload: src },
      ...opts,
    });
  }

  // 3. gs:// -> Local (download)
  if (srcIsGs && !dstIsGs) {
    const s = parseGsUri(src);
    if (opts.recursive) {
      const srcPrefix = s.object ? (s.object.endsWith("/") ? s.object : `${s.object}/`) : "";
      const listUri = `gs://${s.bucket}/${srcPrefix}`;
      const items = await listAllObjects(listUri, opts);
      return runPool(items, concurrency, async (item) => {
        const rel = srcPrefix ? item.name.slice(srcPrefix.length) : item.name;
        const outPath = resolveSafeLocalPath(dst, rel || basename(item.name));
        if (!opts.dryRun) await mkdir(dirname(outPath), { recursive: true });
        return executeApiCall({
          service: "storage",
          segments: ["objects", "get"],
          flags: { bucket: s.bucket, object: item.name, download: outPath },
          ...opts,
        });
      });
    }

    let outPath = dst;
    try {
      const dstInfo = await stat(dst);
      if (dstInfo.isDirectory()) {
        outPath = resolveSafeLocalPath(dst, basename(s.object));
      }
    } catch {
      if (!opts.dryRun) await mkdir(dirname(outPath), { recursive: true });
    }
    return executeApiCall({
      service: "storage",
      segments: ["objects", "get"],
      flags: { bucket: s.bucket, object: s.object, download: outPath },
      ...opts,
    });
  }

  throw new Error("At least one of source or destination must be a gs:// URI.");
}
