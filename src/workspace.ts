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
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  const raw = encodeRfc2822Message(opts);
  return executeApiCall({
    service: "gmail",
    segments: ["users", "messages", "send"],
    flags: { userId: "me" },
    body: { raw },
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });
}

interface GmailMessagePart {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailMessagePart[];
}

export function decodeGmailBody(payload?: GmailMessagePart): string {
  if (!payload) return "";
  let htmlFallback = "";

  function walk(part: GmailMessagePart): string | null {
    if (part.mimeType === "text/plain" && part.body?.data) {
      return Buffer.from(part.body.data, "base64url").toString("utf8");
    }
    if (part.mimeType === "text/html" && part.body?.data && !htmlFallback) {
      htmlFallback = Buffer.from(part.body.data, "base64url").toString("utf8");
    }
    for (const child of part.parts ?? []) {
      const found = walk(child);
      if (found !== null) return found;
    }
    return null;
  }

  const plain = walk(payload);
  if (plain !== null) return plain;
  if (htmlFallback) return htmlFallback;
  if (payload.body?.data) return Buffer.from(payload.body.data, "base64url").toString("utf8");
  return "";
}

export async function gmailList(opts: {
  query?: string;
  maxResults?: number;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  const res = await executeApiCall({
    service: "gmail",
    segments: ["users", "messages", "list"],
    flags: {
      userId: "me",
      ...(opts.query ? { q: opts.query } : {}),
      ...(opts.maxResults ? { maxResults: String(opts.maxResults) } : { maxResults: "10" }),
    },
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });
  if (opts.dryRun || !res || typeof res !== "object") return res;
  const messages = (res as { messages?: Array<{ id: string; threadId: string }> }).messages ?? [];
  const summaries = await Promise.all(
    messages.map(async (m) => {
      const msg = (await executeApiCall({
        service: "gmail",
        segments: ["users", "messages", "get"],
        flags: { userId: "me", id: m.id, format: "metadata" },
        profile: opts.profile,
        impersonateServiceAccount: opts.impersonateServiceAccount,
      })) as {
        id?: string;
        threadId?: string;
        snippet?: string;
        payload?: { headers?: Array<{ name: string; value: string }> };
      };
      const headers = msg.payload?.headers ?? [];
      const h = (name: string) =>
        headers.find((x) => x.name.toLowerCase() === name.toLowerCase())?.value;
      return {
        id: msg.id ?? m.id,
        threadId: msg.threadId ?? m.threadId,
        from: h("From"),
        subject: h("Subject"),
        date: h("Date"),
        snippet: msg.snippet,
      };
    }),
  );
  return { messages: summaries };
}

export async function gmailRead(opts: {
  messageId: string;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  const res = await executeApiCall({
    service: "gmail",
    segments: ["users", "messages", "get"],
    flags: { userId: "me", id: opts.messageId, format: "full" },
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });
  if (opts.dryRun || !res || typeof res !== "object") return res;
  const msg = res as {
    id?: string;
    threadId?: string;
    labelIds?: string[];
    snippet?: string;
    payload?: GmailMessagePart & { headers?: Array<{ name: string; value: string }> };
  };
  const headers = msg.payload?.headers ?? [];
  const h = (name: string) =>
    headers.find((x) => x.name.toLowerCase() === name.toLowerCase())?.value;
  return {
    id: msg.id,
    threadId: msg.threadId,
    labelIds: msg.labelIds,
    from: h("From"),
    to: h("To"),
    subject: h("Subject"),
    date: h("Date"),
    body: decodeGmailBody(msg.payload),
  };
}

export async function exportDriveFile(opts: {
  fileId: string;
  mimeType: string;
  outPath: string;
  profile?: string;
  impersonateServiceAccount?: string;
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
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });
}

export async function driveLs(opts: {
  query?: string;
  folderId?: string;
  maxResults?: number;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  const clauses: string[] = ["trashed = false"];
  if (opts.folderId) clauses.push(`'${opts.folderId.replace(/'/g, "\\'")}' in parents`);
  if (opts.query) clauses.push(opts.query);
  return executeApiCall({
    service: "drive",
    segments: ["files", "list"],
    flags: {
      q: clauses.join(" and "),
      pageSize: String(opts.maxResults ?? 20),
      fields: "files(id,name,mimeType,modifiedTime,size),nextPageToken",
    },
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });
}

export async function driveDownload(opts: {
  fileId: string;
  outPath: string;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  return executeApiCall({
    service: "drive",
    segments: ["files", "get"],
    flags: {
      fileId: opts.fileId,
      download: opts.outPath,
    },
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });
}

export async function uploadDriveFile(opts: {
  filePath: string;
  name?: string;
  folderId?: string;
  profile?: string;
  impersonateServiceAccount?: string;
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
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });
}

export async function sheetsGet(opts: {
  spreadsheetId: string;
  range: string;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  return executeApiCall({
    service: "sheets",
    segments: ["spreadsheets", "values", "get"],
    flags: { spreadsheetId: opts.spreadsheetId, range: opts.range },
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });
}

export async function sheetsAppend(opts: {
  spreadsheetId: string;
  range: string;
  values: unknown[][];
  valueInputOption?: string;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  return executeApiCall({
    service: "sheets",
    segments: ["spreadsheets", "values", "append"],
    flags: {
      spreadsheetId: opts.spreadsheetId,
      range: opts.range,
      valueInputOption: opts.valueInputOption ?? "USER_ENTERED",
    },
    body: { values: opts.values },
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });
}

export async function calendarList(opts: {
  calendarId?: string;
  days?: number;
  maxResults?: number;
  profile?: string;
  impersonateServiceAccount?: string;
  dryRun?: boolean;
}) {
  const now = new Date();
  const days = opts.days ?? 7;
  const maxDate = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
  return executeApiCall({
    service: "calendar",
    segments: ["events", "list"],
    flags: {
      calendarId: opts.calendarId ?? "primary",
      timeMin: now.toISOString(),
      timeMax: maxDate.toISOString(),
      singleEvents: "true",
      orderBy: "startTime",
      maxResults: String(opts.maxResults ?? 20),
    },
    profile: opts.profile,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    dryRun: opts.dryRun,
  });
}
