import { mkdir, open, readdir, stat } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { getAccessToken } from "./auth.js";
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
  quotaProject?: string;
  noQuotaProject?: boolean;
  dryRun?: boolean;
}

export async function gcsLs(
  uri: string | undefined,
  opts: GcsCommonOpts & { fields?: string } = {},
) {
  if (!uri || uri === "gs://") {
    const config = await loadConfig(opts.env ?? process.env.GXC_ENV);
    const project = opts.project ?? config.project;
    if (!project) throw new Error("Project ID is required to list buckets. Pass --project <id>.");
    return executeApiCall({
      service: "storage",
      segments: ["buckets", "list"],
      flags: { project, ...(opts.fields ? { fields: opts.fields } : {}) },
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
    },
    ...opts,
  });
}

export async function gcsRm(uri: string, opts: GcsCommonOpts = {}) {
  const { bucket, object } = parseGsUri(uri);
  if (!object) throw new Error(`Object path is required for rm: "${uri}"`);
  return executeApiCall({
    service: "storage",
    segments: ["objects", "delete"],
    flags: { bucket, object },
    ...opts,
  });
}

export async function gcsCat(
  uri: string,
  opts: GcsCommonOpts = {},
): Promise<string | Record<string, unknown>> {
  const { bucket, object } = parseGsUri(uri);
  if (!object) throw new Error(`Object path is required for cat: "${uri}"`);
  const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(object)}?alt=media`;

  if (opts.dryRun) {
    return { dryRun: true, method: "GET", url, headers: { Authorization: "Bearer <REDACTED>" } };
  }

  const token = await getAccessToken(opts.profile);
  const res = await fetchWithRetry(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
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
  return res.text();
}

export async function resumableUploadFile(opts: {
  bucket: string;
  object: string;
  filePath: string;
  contentType?: string;
  profile?: string;
  quotaProject?: string;
  dryRun?: boolean;
}) {
  const info = await stat(opts.filePath);
  const totalBytes = info.size;
  const contentType = guessMime(opts.filePath, opts.contentType);
  const initUrl = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(opts.bucket)}/o?uploadType=resumable&name=${encodeURIComponent(opts.object)}`;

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
      ...(opts.quotaProject ? { "X-Goog-User-Project": opts.quotaProject } : {}),
    },
    body: JSON.stringify({ name: opts.object }),
  });

  if (!initRes.ok) {
    throw new Error(JSON.stringify(formatApiError(initRes.status, await initRes.text())));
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
        offset += bytesRead;
        continue;
      }
      if (!putRes.ok) {
        throw new Error(JSON.stringify(formatApiError(putRes.status, await putRes.text())));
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
      const listRes = (await gcsLs(src, { ...opts, dryRun: false })) as {
        items?: Array<{ name: string }>;
      };
      const items = (listRes.items ?? []).filter((i) => !i.name.endsWith("/"));
      return runPool(items, concurrency, async (item) => {
        const rel = s.object ? item.name.slice(s.object.length).replace(/^\/+/, "") : item.name;
        const outPath = join(dst, rel || basename(item.name));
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
      if (dstInfo.isDirectory()) outPath = join(dst, basename(s.object));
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
