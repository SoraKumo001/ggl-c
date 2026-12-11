import { readFile, writeFile } from "node:fs/promises";
import { extname } from "node:path";
import type { DiscoveryDoc, DiscoveryMethod } from "./discovery.js";

const MIME_MAP: Record<string, string> = {
  ".json": "application/json",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".html": "text/html",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
};

export function guessMime(filePath: string, override?: string): string {
  return override ?? MIME_MAP[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

export async function buildUploadRequest(
  doc: DiscoveryDoc,
  method: DiscoveryMethod,
  flags: Record<string, string>,
  uploadPath: string,
  metadataBody?: unknown,
) {
  const simplePath = method.mediaUpload?.protocols?.simple?.path;
  if (!simplePath) {
    throw new Error(`Method "${method.id}" does not advertise simple media upload.`);
  }

  const root = doc.rootUrl.replace(/\/$/, "");
  const expanded = simplePath.replace(/\{(\+?)([^}]+)\}/g, (_, plus: string, key: string) => {
    const val = flags[key];
    if (!val) throw new Error(`Missing required path parameter: --${key}`);
    return plus === "+"
      ? val.split("/").map(encodeURIComponent).join("/")
      : encodeURIComponent(val);
  });

  const url = new URL(expanded, root);
  for (const [key, spec] of Object.entries(method.parameters ?? {})) {
    if (spec.location === "query" && flags[key] !== undefined) {
      url.searchParams.set(key, flags[key]);
    }
  }

  const fileBuf = await readFile(uploadPath);
  const contentType = guessMime(uploadPath, flags["content-type"]);

  if (metadataBody) {
    url.searchParams.set("uploadType", "multipart");
    const boundary = `gxc_${Date.now().toString(16)}`;
    const head = Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadataBody)}\r\n` +
        `--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`,
      "utf8",
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
    return {
      url: url.toString(),
      contentType: `multipart/related; boundary=${boundary}`,
      payload: Buffer.concat([head, fileBuf, tail]),
    };
  }

  url.searchParams.set("uploadType", "media");
  return {
    url: url.toString(),
    contentType,
    payload: fileBuf,
  };
}

export async function saveMediaResponse(res: Response, outPath: string) {
  const buf = Buffer.from(await res.arrayBuffer());
  await writeFile(outPath, buf);
  return {
    downloaded: outPath,
    bytes: buf.length,
    contentType: res.headers.get("content-type") ?? "application/octet-stream",
  };
}
