import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const CACHE_DIR = join(homedir(), ".cache", "gxc", "discovery");
const TTL_MS = 24 * 60 * 60 * 1000;
const DIRECTORY_URL = "https://discovery.googleapis.com/discovery/v1/apis";

export interface DirectoryItem {
  name: string;
  version: string;
  title: string;
  preferred?: boolean;
  discoveryRestUrl: string;
}

export interface DiscoveryMethod {
  id: string;
  path: string;
  httpMethod: string;
  description?: string;
  parameters?: Record<
    string,
    { location: "path" | "query"; required?: boolean; type?: string; description?: string }
  >;
  request?: { $ref: string };
  response?: { $ref: string };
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

export function parseServiceSpec(spec: string): { name: string; version?: string; label: string } {
  const idx = spec.indexOf("@");
  if (idx === -1) return { name: spec, label: spec };
  const name = spec.slice(0, idx);
  const version = spec.slice(idx + 1) || undefined;
  return { name, version, label: version ? `${name}@${version}` : name };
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

export async function listServices(includeAllVersions = false): Promise<DirectoryItem[]> {
  const dir = await fetchCachedJson<{ items: DirectoryItem[] }>("_directory_all", DIRECTORY_URL);
  return includeAllVersions ? dir.items : dir.items.filter((item) => item.preferred);
}

export async function getServiceDoc(serviceSpec: string): Promise<DiscoveryDoc> {
  const { name, version } = parseServiceSpec(serviceSpec);
  const all = await listServices(true);
  const hit = version
    ? all.find((s) => s.name === name && s.version === version)
    : (all.find((s) => s.name === name && s.preferred) ?? all.find((s) => s.name === name));

  if (!hit) {
    const available = all.filter((s) => s.name === name).map((s) => s.version);
    if (available.length > 0) {
      throw new Error(
        `Version "${version}" not found for "${name}". Available: ${available.join(", ")}`,
      );
    }
    throw new Error(`Unknown Google API service: "${serviceSpec}"`);
  }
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
  flags: Record<string, string>,
): string {
  const base = `${doc.rootUrl.replace(/\/$/, "")}/${doc.servicePath.replace(/^\//, "")}`;
  const expandedPath = method.path.replace(/\{(\+?)([^}]+)\}/g, (_, plus: string, key: string) => {
    const val = flags[key];
    if (!val) throw new Error(`Missing required path parameter: --${key}`);
    return plus === "+"
      ? val.split("/").map(encodeURIComponent).join("/")
      : encodeURIComponent(val);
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

export function flattenMethods(doc: DiscoveryDoc, serviceLabel = doc.name): FlattenedMethod[] {
  const out: FlattenedMethod[] = [];

  function walk(node: DiscoveryResource, path: string[]) {
    for (const [name, method] of Object.entries(node.methods ?? {})) {
      const segs = [...path, name];
      out.push({
        service: serviceLabel,
        command: `ggl-c ${serviceLabel} ${segs.join(" ")}`,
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
