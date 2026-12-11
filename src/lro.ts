import type { DiscoveryDoc } from "./discovery.js";

type OperationObj = Record<string, unknown>;

export function isPendingOperation(data: unknown): data is OperationObj {
  if (!data || typeof data !== "object") return false;
  const obj = data as OperationObj;
  if (obj.kind === "compute#operation" && typeof obj.selfLink === "string") {
    return obj.status !== "DONE";
  }
  if (typeof obj.name === "string" && obj.name.includes("/operations/")) {
    return obj.done !== true;
  }
  return false;
}

function getPollUrl(doc: DiscoveryDoc, op: OperationObj): string {
  if (typeof op.selfLink === "string") return op.selfLink;
  const root = doc.rootUrl.replace(/\/$/, "");
  const name = String(op.name).replace(/^\//, "");
  return `${root}/${doc.version}/${name}`;
}

export async function waitForOperation(
  doc: DiscoveryDoc,
  initialOp: OperationObj,
  token: string,
  timeoutSec = 300
): Promise<OperationObj> {
  const pollUrl = getPollUrl(doc, initialOp);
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

    const res = await fetch(pollUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Operation polling failed (${res.status}): ${text}`);
    }
    current = JSON.parse(text) as OperationObj;
  }

  return current;
}
