import { getAccessToken } from "./auth.js";
import { applyDefaultParams, loadConfig } from "./config.js";
import { buildRequestUrl, getServiceDoc, parseServiceSpec, resolveMethod } from "./discovery.js";
import { formatApiError } from "./errors.js";
import { fetchWithRetry } from "./http.js";
import { isPendingOperation, waitForOperation } from "./lro.js";
import { buildUploadRequest, saveMediaResponse } from "./media.js";
import { WORKSPACE_SERVICES } from "./workspace.js";

const READ_ONLY_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export interface ExecuteOptions {
  service: string;
  segments: string[];
  flags: Record<string, string>;
  body?: unknown;
  dryRun?: boolean;
  wait?: boolean;
  timeoutSec?: number;
  httpTimeoutSec?: number;
  env?: string;
  profile?: string;
  impersonateServiceAccount?: string;
  quotaProject?: string;
  noQuotaProject?: boolean;
  readOnly?: boolean;
}

export async function executeApiCall(opts: ExecuteOptions): Promise<unknown> {
  const doc = await getServiceDoc(opts.service);
  const method = resolveMethod(doc, opts.segments);

  if (opts.readOnly && !READ_ONLY_METHODS.has(method.httpMethod.toUpperCase())) {
    throw new Error(
      `Blocked by --read-only mode: ${method.httpMethod} ${method.id} is a mutating operation.`,
    );
  }

  const config = await loadConfig(opts.env ?? process.env.GXC_ENV);
  const effectiveFlags = applyDefaultParams(method, opts.flags, config);
  const { name: serviceName } = parseServiceSpec(opts.service);
  const isWorkspace = WORKSPACE_SERVICES.has(serviceName);
  const explicitQuota = opts.quotaProject ?? effectiveFlags["quota-project"];
  const quotaProject = opts.noQuotaProject
    ? undefined
    : (explicitQuota ?? (isWorkspace ? undefined : config.quotaProject));

  const uploadPath = effectiveFlags.upload;
  const downloadPath = effectiveFlags.download;

  if (opts.readOnly && (uploadPath || downloadPath)) {
    throw new Error("Blocked by --read-only mode: file upload and download are disabled.");
  }

  let url: string;
  let contentType: string | undefined;
  let payload: string | Uint8Array<ArrayBuffer> | undefined;

  if (uploadPath) {
    if (opts.dryRun) {
      const simplePath = method.mediaUpload?.protocols?.simple?.path;
      if (!simplePath) {
        throw new Error(`Method "${method.id}" does not advertise simple media upload.`);
      }
      const root = doc.rootUrl.replace(/\/$/, "");
      const expanded = simplePath.replace(/\{(\+?)([^}]+)\}/g, (_, plus: string, key: string) => {
        const val = effectiveFlags[key];
        if (!val) throw new Error(`Missing required path parameter: --${key}`);
        return plus === "+"
          ? val.split("/").map(encodeURIComponent).join("/")
          : encodeURIComponent(val);
      });
      const previewUrl = new URL(expanded, root);
      for (const [key, spec] of Object.entries(method.parameters ?? {})) {
        if (spec.location === "query" && effectiveFlags[key] !== undefined) {
          previewUrl.searchParams.set(key, effectiveFlags[key]);
        }
      }
      previewUrl.searchParams.set("uploadType", opts.body ? "multipart" : "media");
      url = previewUrl.toString();
    } else {
      const up = await buildUploadRequest(doc, method, effectiveFlags, uploadPath, opts.body);
      url = up.url;
      contentType = up.contentType;
      payload = Uint8Array.from(up.payload);
    }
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

  const extraHeaders: Record<string, string> = {
    ...(contentType ? { "Content-Type": contentType } : {}),
    ...(quotaProject ? { "X-Goog-User-Project": quotaProject } : {}),
  };

  if (opts.dryRun) {
    return {
      dryRun: true,
      method: method.httpMethod,
      url,
      headers: {
        Authorization: "Bearer <REDACTED>",
        ...extraHeaders,
      },
      ...(uploadPath ? { uploadFile: uploadPath } : {}),
      ...(downloadPath ? { downloadFile: downloadPath } : {}),
      ...(opts.body !== undefined ? { body: opts.body } : {}),
    };
  }

  const httpTimeoutSec =
    opts.httpTimeoutSec ??
    (process.env.GXC_HTTP_TIMEOUT ? Number(process.env.GXC_HTTP_TIMEOUT) : undefined);

  const token = await getAccessToken(opts.profile, {
    impersonateServiceAccount: opts.impersonateServiceAccount,
  });
  const res = await fetchWithRetry(
    url,
    {
      method: method.httpMethod,
      headers: {
        Authorization: `Bearer ${token}`,
        ...extraHeaders,
      },
      ...(payload !== undefined ? { body: payload } : {}),
    },
    httpTimeoutSec !== undefined ? { timeoutMs: httpTimeoutSec * 1000 } : {},
  );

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
  let parsed: unknown = {};
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (opts.wait && isPendingOperation(parsed)) {
    parsed = await waitForOperation(
      doc,
      parsed,
      token,
      opts.timeoutSec ?? 300,
      undefined,
      quotaProject,
    );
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
  httpTimeoutSec?: number;
  env?: string;
  profile?: string;
  impersonateServiceAccount?: string;
  quotaProject?: string;
  noQuotaProject?: boolean;
  readOnly?: boolean;
}

function assertAllowedRawUrl(parsedUrl: URL): void {
  if (parsedUrl.protocol !== "https:") {
    throw new Error(
      `Blocked raw request: only https:// URLs are allowed (got ${parsedUrl.protocol}).`,
    );
  }
  const host = parsedUrl.hostname.toLowerCase();
  if (host !== "googleapis.com" && !host.endsWith(".googleapis.com")) {
    throw new Error(`Blocked raw request: host "${host}" is not a *.googleapis.com domain.`);
  }
}

export async function executeRawCall(opts: RawExecuteOptions): Promise<unknown> {
  const httpMethod = opts.httpMethod.toUpperCase();
  if (opts.readOnly && !READ_ONLY_METHODS.has(httpMethod)) {
    throw new Error(`Blocked by --read-only mode: ${httpMethod} is a mutating operation.`);
  }

  const config = await loadConfig(opts.env ?? process.env.GXC_ENV);
  const quotaProject = opts.noQuotaProject ? undefined : (opts.quotaProject ?? config.quotaProject);

  const parsedUrl = new URL(opts.url);
  assertAllowedRawUrl(parsedUrl);
  if (opts.fields) parsedUrl.searchParams.set("fields", opts.fields);
  const url = parsedUrl.toString();

  const hasBody = opts.body !== undefined;
  const contentType = hasBody ? "application/json" : undefined;
  const payload = hasBody ? JSON.stringify(opts.body) : undefined;

  const extraHeaders: Record<string, string> = {
    ...(contentType ? { "Content-Type": contentType } : {}),
    ...(quotaProject ? { "X-Goog-User-Project": quotaProject } : {}),
  };

  if (opts.dryRun) {
    return {
      dryRun: true,
      method: httpMethod,
      url,
      headers: {
        Authorization: "Bearer <REDACTED>",
        ...extraHeaders,
      },
      ...(hasBody ? { body: opts.body } : {}),
    };
  }

  const httpTimeoutSec =
    opts.httpTimeoutSec ??
    (process.env.GXC_HTTP_TIMEOUT ? Number(process.env.GXC_HTTP_TIMEOUT) : undefined);

  const token = await getAccessToken(opts.profile, {
    impersonateServiceAccount: opts.impersonateServiceAccount,
  });
  const res = await fetchWithRetry(
    url,
    {
      method: httpMethod,
      headers: {
        Authorization: `Bearer ${token}`,
        ...extraHeaders,
      },
      ...(payload !== undefined ? { body: payload } : {}),
    },
    httpTimeoutSec !== undefined ? { timeoutMs: httpTimeoutSec * 1000 } : {},
  );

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
  let parsed: unknown = {};
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (opts.wait && isPendingOperation(parsed)) {
    parsed = await waitForOperation(
      undefined,
      parsed,
      token,
      opts.timeoutSec ?? 300,
      parsedUrl.origin,
      quotaProject,
    );
  }
  return parsed;
}
