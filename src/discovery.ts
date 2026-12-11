import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const CACHE_DIR = join(homedir(), ".cache", "gxc", "discovery");
const TTL_MS = 24 * 60 * 60 * 1000;
const DIRECTORY_URL = "https://discovery.googleapis.com/discovery/v1/apis?preferred=true";

export interface DiscoveryMethod {
  id: string;
  path: string;
  httpMethod: string;
  description?: string;
  parameters?: Record<string, { location: "path" | "query"; required?: boolean; type?: string; description?: string }>;
  request?: { $ref: string };
  supportsMediaUpload?: boolean;
  supportsMediaDownload?: boolean;
  mediaUpload?: {
    protocols?: {
      simple?: { path?: string };
    };
  };
}

export interface DiscoveryResource {
  methods?: Record<string, DiscoveryMethod>;
  resources?: Record<string, DiscoveryResource>;
}

export interface DiscoveryDoc {
  name: string;
  version: string;
  rootUrl: string;
  servicePath: string;
  schemas?: Record<string, Record<string, unknown>>;
  resources?: Record<string, DiscoveryResource>;
  methods?: Record<string, DiscoveryMethod>;
}

export interface FlattenedMethod {
  service: string;
  command: string;
  methodId: string;
  httpMethod: string;
  description: string;
  params: string;
}

async function fetchCachedJson<T>(cacheKey: string, url: string): Promise<T> {
  await mkdir(CACHE_DIR, { recursive: true });
  const filePath = join(CACHE_DIR, `${cacheKey}.json`);

  try {
    const info = await stat(filePath);
    if (Date.now() - info.mtimeMs < TTL_MS) {
      return JSON.parse(await readFile(filePath, "utf8")) as T;
    }
  } catch {
    // cache miss
  }

  const res = await fetch(url);
  if (!res.ok) throw new Error(`Discovery fetch failed (${res.status}): ${url}`);
  const data = (await res.json()) as T;
  await writeFile(filePath, JSON.stringify(data), "utf8");
  return data;
}

export async function listServices() {
  const dir = await fetchCachedJson<{
    items: Array<{ name: string; version: string; title: string; discoveryRestUrl: string }>;
  }>("_directory", DIRECTORY_URL);
  return dir.items;
}

export async function getServiceDoc(service: string): Promise<DiscoveryDoc> {
  const services = await listServices();
  const hit = services.find((s) => s.name === service);
  if (!hit) throw new Error(`Unknown Google API service: "${service}"`);
  return fetchCachedJson<DiscoveryDoc>(`${hit.name}_${hit.version}`, hit.discoveryRestUrl);
}

export function resolveMethod(doc: DiscoveryDoc, segments: string[]): DiscoveryMethod {
  if (segments.length === 0) throw new Error("Resource/method path is required.");
  const methodName = segments[segments.length - 1];
  const resourcePath = segments.slice(0, -1);

  let current: DiscoveryResource = doc;
  for (const resName of resourcePath) {
    const next = current.resources?.[resName];
    if (!next) {
      const available = Object.keys(current.resources ?? {}).join(", ");
      throw new Error(`Unknown resource "${resName}". Available: ${available || "(none)"}`);
    }
    current = next;
  }

  const method = current.methods?.[methodName];
  if (!method) {
    const available = Object.keys(current.methods ?? {}).join(", ");
    throw new Error(`Unknown method "${methodName}". Available: ${available || "(none)"}`);
  }
  return method;
}

export function buildRequestUrl(
  doc: DiscoveryDoc,
  method: DiscoveryMethod,
  flags: Record<string, string>
): string {
  const base = doc.rootUrl.replace(/\/$/, "") + "/" + doc.servicePath.replace(/^\//, "");
  const expandedPath = method.path.replace(/\{(\+?)([^}]+)\}/g, (_, plus: string, key: string) => {
    const val = flags[key];
    if (!val) throw new Error(`Missing required path parameter: --${key}`);
    return plus === "+" ? val.split("/").map(encodeURIComponent).join("/") : encodeURIComponent(val);
  });

  const url = new URL(expandedPath.replace(/^\//, ""), base);
  for (const [key, spec] of Object.entries(method.parameters ?? {})) {
    if (spec.location === "query" && flags[key] !== undefined) {
      url.searchParams.set(key, flags[key]);
    }
  }
  if (flags.fields) url.searchParams.set("fields", flags.fields);
  return url.toString();
}

export function flattenMethods(doc: DiscoveryDoc): FlattenedMethod[] {
  const out: FlattenedMethod[] = [];

  function walk(node: DiscoveryResource, path: string[]) {
    for (const [name, method] of Object.entries(node.methods ?? {})) {
      const segs = [...path, name];
      out.push({
        service: doc.name,
        command: `gxc ${doc.name} ${segs.join(" ")}`,
        methodId: method.id ?? `${doc.name}.${segs.join(".")}`,
        httpMethod: method.httpMethod,
        description: (method.description ?? "").replace(/\s+/g, " ").trim(),
        params: Object.keys(method.parameters ?? {}).join(" "),
      });
    }
    for (const [resName, child] of Object.entries(node.resources ?? {})) {
      walk(child, [...path, resName]);
    }
  }

  walk(doc, []);
  return out;
}
