import type { DiscoveryDoc } from "./discovery.js";
import { fetchWithRetry } from "./http.js";

type OperationObj = Record<string, unknown>;

export function isPendingOperation(data: unknown): data is OperationObj {
  if (!data || typeof data !== "object") return false;
  const obj = data as OperationObj;
  if (typeof obj.selfLink === "string" && typeof obj.status === "string") {
    return obj.status !== "DONE";
  }
  if (
    typeof obj.name === "string" &&
    (obj.name.startsWith("operations/") || obj.name.includes("/operations/"))
  ) {
    return obj.done !== true;
  }
  return false;
}

function getPollUrl(
  doc: DiscoveryDoc | undefined,
  op: OperationObj,
  fallbackOrigin?: string,
): string {
  if (typeof op.selfLink === "string") return op.selfLink;
  const name = String(op.name).replace(/^\//, "");
  if (doc) {
    const root = doc.rootUrl.replace(/\/$/, "");
    const svcPath = doc.servicePath.replace(/^\/|\/$/g, "");
    return svcPath ? `${root}/${svcPath}/${name}` : `${root}/${doc.version}/${name}`;
  }
  if (fallbackOrigin) {
    return `${fallbackOrigin.replace(/\/$/, "")}/v1/${name}`;
  }
  throw new Error(`Cannot determine operation poll URL for: ${name}`);
}

export async function waitForOperation(
  doc: DiscoveryDoc | undefined,
  initialOp: OperationObj,
  token: string,
  timeoutSec = 300,
  fallbackOrigin?: string,
  quotaProject?: string,
): Promise<OperationObj> {
  const pollUrl = getPollUrl(doc, initialOp, fallbackOrigin);
  const start = Date.now();
  let intervalMs = 1000;
  let current = initialOp;

  while (isPendingOperation(current)) {
    const elapsedSec = Math.floor((Date.now() - start) / 1000);
    if (elapsedSec >= timeoutSec) {
      throw new Error(`Timed out after ${timeoutSec}s waiting for operation: ${pollUrl}`);
    }
    process.stderr.write(`Waiting for operation... (${elapsedSec}s)\n`);
    await new Promise((r) => setTimeout(r, intervalMs));
    intervalMs = Math.min(intervalMs * 1.5, 10_000);

    const res = await fetchWithRetry(pollUrl, {
      headers: {
        Authorization: `Bearer ${token}`,
        ...(quotaProject ? { "X-Goog-User-Project": quotaProject } : {}),
      },
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Operation polling failed (${res.status}): ${text}`);
    }
    current = JSON.parse(text) as OperationObj;
  }

  return current;
}
