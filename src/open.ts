import { spawn } from "node:child_process";
import { loadConfig } from "./config.js";

const TARGETS: Record<string, (project?: string, api?: string) => string> = {
  dashboard: (p) => withProject("https://console.cloud.google.com/home/dashboard", p),
  oauth: (p) => withProject("https://console.cloud.google.com/auth/overview", p),
  "oauth-personal": () => "https://console.cloud.google.com/auth/overview/personal",
  "oauth-clients": (p) => withProject("https://console.cloud.google.com/auth/clients", p),
  credentials: (p) => withProject("https://console.cloud.google.com/apis/credentials", p),
  library: (p, api) =>
    withProject(
      api
        ? `https://console.cloud.google.com/apis/library/${encodeURIComponent(api)}`
        : "https://console.cloud.google.com/apis/library",
      p,
    ),
  iam: (p) => withProject("https://console.cloud.google.com/iam-admin/iam", p),
  serviceaccounts: (p) =>
    withProject("https://console.cloud.google.com/iam-admin/serviceaccounts", p),
  billing: (p) => withProject("https://console.cloud.google.com/billing", p),
  firebase: (p) =>
    p
      ? `https://console.firebase.google.com/project/${encodeURIComponent(p)}/overview`
      : "https://console.firebase.google.com/",
};

function withProject(baseUrl: string, project?: string): string {
  if (!project) return baseUrl;
  const u = new URL(baseUrl);
  u.searchParams.set("project", project);
  return u.toString();
}

export function listOpenTargets(): string[] {
  return Object.keys(TARGETS);
}

export function launchBrowser(url: string): void {
  const platform = process.platform;
  const child =
    platform === "win32"
      ? spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" })
      : platform === "darwin"
        ? spawn("open", [url], { detached: true, stdio: "ignore" })
        : spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
  child.unref();
}

export async function openConsolePage(
  target = "dashboard",
  opts: { project?: string; api?: string; env?: string; printOnly?: boolean } = {},
) {
  const builder = TARGETS[target];
  if (!builder) {
    throw new Error(`Unknown open target "${target}". Available: ${listOpenTargets().join(", ")}`);
  }

  const config = await loadConfig(opts.env ?? process.env.GXC_ENV);
  const project = opts.project ?? config.project;
  const url = builder(project, opts.api);

  if (!opts.printOnly) {
    launchBrowser(url);
  }

  return {
    target,
    ...(project ? { project } : {}),
    url,
    opened: !opts.printOnly,
  };
}
