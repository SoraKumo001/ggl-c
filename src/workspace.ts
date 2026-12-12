import { basename } from "node:path";
import { executeApiCall } from "./executor.js";

export const WORKSPACE_SERVICES = new Set([
  "gmail",
  "drive",
  "calendar",
  "sheets",
  "docs",
  "slides",
  "tasks",
  "people",
  "forms",
  "chat",
  "admin",
]);

const EXPORT_MIME_ALIASES: Record<string, string> = {
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  html: "text/html",
  csv: "text/csv",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export function resolveExportMime(input: string): string {
  return EXPORT_MIME_ALIASES[input.toLowerCase()] ?? input;
}

function sanitizeHeader(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function encodeHeaderValue(value: string): string {
  const clean = sanitizeHeader(value);
  // Use RFC 2047 UTF-8 Base64 encoding when non-ASCII characters are present
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

function chunkBase64(b64: string, width = 76): string {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += width) {
    lines.push(b64.slice(i, i + width));
  }
  return lines.join("\r\n");
}

export function encodeRfc2822Message(opts: {
  to: string;
  subject: string;
  body: string;
  cc?: string;
  bcc?: string;
  from?: string;
}): string {
  const headers: string[] = [];
  if (opts.from) headers.push(`From: ${sanitizeHeader(opts.from)}`);
  headers.push(`To: ${sanitizeHeader(opts.to)}`);
  if (opts.cc) headers.push(`Cc: ${sanitizeHeader(opts.cc)}`);
  if (opts.bcc) headers.push(`Bcc: ${sanitizeHeader(opts.bcc)}`);
  headers.push(`Subject: ${encodeHeaderValue(opts.subject)}`);
  headers.push("MIME-Version: 1.0");
  headers.push('Content-Type: text/plain; charset="UTF-8"');
  headers.push("Content-Transfer-Encoding: base64");

  const bodyB64 = chunkBase64(Buffer.from(opts.body, "utf8").toString("base64"));
  const rfc2822 = `${headers.join("\r\n")}\r\n\r\n${bodyB64}`;
  return Buffer.from(rfc2822, "utf8").toString("base64url");
}

export async function sendGmailMessage(opts: {
  to: string;
  subject: string;
  body: string;
  cc?: string;
  bcc?: string;
  from?: string;
  profile?: string;
  dryRun?: boolean;
}) {
  const raw = encodeRfc2822Message(opts);
  return executeApiCall({
    service: "gmail",
    segments: ["users", "messages", "send"],
    flags: { userId: "me" },
    body: { raw },
    profile: opts.profile,
    dryRun: opts.dryRun,
  });
}

export async function exportDriveFile(opts: {
  fileId: string;
  mimeType: string;
  outPath: string;
  profile?: string;
  dryRun?: boolean;
}) {
  const mimeType = resolveExportMime(opts.mimeType);
  return executeApiCall({
    service: "drive",
    segments: ["files", "export"],
    flags: {
      fileId: opts.fileId,
      mimeType,
      download: opts.outPath,
    },
    profile: opts.profile,
    dryRun: opts.dryRun,
  });
}

export async function uploadDriveFile(opts: {
  filePath: string;
  name?: string;
  folderId?: string;
  profile?: string;
  dryRun?: boolean;
}) {
  const metadata: Record<string, unknown> = {
    name: opts.name ?? basename(opts.filePath),
    ...(opts.folderId ? { parents: [opts.folderId] } : {}),
  };
  return executeApiCall({
    service: "drive",
    segments: ["files", "create"],
    flags: { upload: opts.filePath },
    body: metadata,
    profile: opts.profile,
    dryRun: opts.dryRun,
  });
}
