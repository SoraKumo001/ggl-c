import { getAccessToken } from "./auth.js";
import { applyDefaultParams, loadConfig } from "./config.js";
import { buildRequestUrl, getServiceDoc, resolveMethod } from "./discovery.js";
import { formatApiError } from "./errors.js";
import { isPendingOperation, waitForOperation } from "./lro.js";
import { buildUploadRequest, saveMediaResponse } from "./media.js";

export interface ExecuteOptions {
  service: string;
  segments: string[];
  flags: Record<string, string>;
  body?: unknown;
  dryRun?: boolean;
  wait?: boolean;
  timeoutSec?: number;
  env?: string;
}

export async function executeApiCall(opts: ExecuteOptions): Promise<unknown> {
  const doc = await getServiceDoc(opts.service);
  const method = resolveMethod(doc, opts.segments);
  const config = await loadConfig(opts.env ?? process.env.GXC_ENV);
  const effectiveFlags = applyDefaultParams(method, opts.flags, config);

  const uploadPath = effectiveFlags.upload;
  const downloadPath = effectiveFlags.download;

  let url: string;
  let contentType: string | undefined;
  let payload: string | Uint8Array<ArrayBuffer> | undefined;

  if (uploadPath) {
    const up = await buildUploadRequest(doc, method, effectiveFlags, uploadPath, opts.body);
    url = up.url;
    contentType = up.contentType;
    payload = Uint8Array.from(up.payload);
  } else {
    url = buildRequestUrl(doc, method, effectiveFlags);
    if (downloadPath) {
      const u = new URL(url);
      u.searchParams.set("alt", "media");
      url = u.toString();
    }
    if (opts.body !== undefined) {
      contentType = "application/json";
      payload = JSON.stringify(opts.body);
    }
  }

  if (opts.dryRun) {
    return {
      dryRun: true,
      method: method.httpMethod,
      url,
      headers: {
        Authorization: "Bearer <REDACTED>",
        ...(contentType ? { "Content-Type": contentType } : {}),
      },
      ...(uploadPath ? { uploadFile: uploadPath } : {}),
      ...(downloadPath ? { downloadFile: downloadPath } : {}),
      ...(opts.body !== undefined ? { body: opts.body } : {}),
    };
  }

  const token = await getAccessToken();
  const res = await fetch(url, {
    method: method.httpMethod,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(contentType ? { "Content-Type": contentType } : {}),
    },
    ...(payload !== undefined ? { body: payload } : {}),
  });

  if (!res.ok) {
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // plain text response
    }
    throw new Error(JSON.stringify(formatApiError(res.status, parsed)));
  }

  if (downloadPath) {
    return saveMediaResponse(res, downloadPath);
  }

  const text = await res.text();
  let parsed: unknown = text ? JSON.parse(text) : {};
  if (opts.wait && isPendingOperation(parsed)) {
    parsed = await waitForOperation(doc, parsed, token, opts.timeoutSec ?? 300);
  }
  return parsed;
}

export interface RawExecuteOptions {
  httpMethod: string;
  url: string;
  fields?: string;
  body?: unknown;
  dryRun?: boolean;
  wait?: boolean;
  timeoutSec?: number;
}

export async function executeRawCall(opts: RawExecuteOptions): Promise<unknown> {
  const httpMethod = opts.httpMethod.toUpperCase();
  const parsedUrl = new URL(opts.url);
  if (opts.fields) parsedUrl.searchParams.set("fields", opts.fields);
  const url = parsedUrl.toString();

  const hasBody = opts.body !== undefined;
  const contentType = hasBody ? "application/json" : undefined;
  const payload = hasBody ? JSON.stringify(opts.body) : undefined;

  if (opts.dryRun) {
    return {
      dryRun: true,
      method: httpMethod,
      url,
      headers: {
        Authorization: "Bearer <REDACTED>",
        ...(contentType ? { "Content-Type": contentType } : {}),
      },
      ...(hasBody ? { body: opts.body } : {}),
    };
  }

  const token = await getAccessToken();
  const res = await fetch(url, {
    method: httpMethod,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(contentType ? { "Content-Type": contentType } : {}),
    },
    ...(payload !== undefined ? { body: payload } : {}),
  });

  if (!res.ok) {
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // plain text response
    }
    throw new Error(JSON.stringify(formatApiError(res.status, parsed)));
  }

  const text = await res.text();
  let parsed: unknown = text ? JSON.parse(text) : {};
  if (opts.wait && isPendingOperation(parsed)) {
    parsed = await waitForOperation(undefined, parsed, token, opts.timeoutSec ?? 300, parsedUrl.origin);
  }
  return parsed;
}
