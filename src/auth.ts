import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { GoogleAuth } from "google-auth-library";
import { launchBrowser } from "./open.js";

const CONFIG_DIR = join(homedir(), ".config", "gxc");
const PROFILES_DIR = join(CONFIG_DIR, "profiles");
const ACTIVE_PROFILE_FILE = join(CONFIG_DIR, "active-profile");
const CLIENT_FILE = join(CONFIG_DIR, "oauth-client.json");
const LEGACY_CREDS_FILE = join(CONFIG_DIR, "credentials.json");

const DEFAULT_PROFILE = "default";
const DEFAULT_SCOPE = "https://www.googleapis.com/auth/cloud-platform";

export const SCOPE_BUNDLES: Record<string, string[]> = {
  gcp: ["https://www.googleapis.com/auth/cloud-platform"],
  firebase: [
    "https://www.googleapis.com/auth/firebase",
    "https://www.googleapis.com/auth/datastore",
    "https://www.googleapis.com/auth/firebase.messaging",
    "https://www.googleapis.com/auth/cloud-platform",
  ],
  searchconsole: ["https://www.googleapis.com/auth/webmasters"],
  "workspace-readonly": [
    "https://www.googleapis.com/auth/drive.readonly",
    "https://www.googleapis.com/auth/gmail.readonly",
    "https://www.googleapis.com/auth/calendar.readonly",
    "https://www.googleapis.com/auth/spreadsheets.readonly",
    "https://www.googleapis.com/auth/documents.readonly",
    "https://www.googleapis.com/auth/presentations.readonly",
    "https://www.googleapis.com/auth/tasks.readonly",
    "https://www.googleapis.com/auth/contacts.readonly",
    "https://www.googleapis.com/auth/forms.body.readonly",
    "https://www.googleapis.com/auth/forms.responses.readonly",
  ],
  workspace: [
    "https://www.googleapis.com/auth/drive",
    "https://www.googleapis.com/auth/gmail.modify",
    "https://www.googleapis.com/auth/gmail.send",
    "https://www.googleapis.com/auth/calendar",
    "https://www.googleapis.com/auth/spreadsheets",
    "https://www.googleapis.com/auth/documents",
    "https://www.googleapis.com/auth/presentations",
    "https://www.googleapis.com/auth/tasks",
    "https://www.googleapis.com/auth/contacts",
    "https://www.googleapis.com/auth/forms.body",
    "https://www.googleapis.com/auth/forms.responses.readonly",
  ],
};

export function resolveScopes(opts: { bundle?: string; scopes?: string[] }): string[] {
  const result = new Set<string>();
  if (opts.bundle) {
    for (const rawName of opts.bundle
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)) {
      const list = SCOPE_BUNDLES[rawName];
      if (!list) {
        throw new Error(
          `Unknown scope bundle "${rawName}". Available: ${Object.keys(SCOPE_BUNDLES).join(", ")}`,
        );
      }
      for (const s of list) result.add(s);
    }
  }
  for (const s of opts.scopes ?? []) {
    if (s.trim()) result.add(s.trim());
  }
  if (result.size === 0) result.add(DEFAULT_SCOPE);
  return [...result];
}
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";

interface OAuthClientConfig {
  clientId: string;
  clientSecret: string;
}

type StoredCredentials =
  | {
      type: "oauth";
      clientId: string;
      clientSecret: string;
      refreshToken: string;
      accessToken: string;
      expiresAt: number;
      scopes: string[];
      email?: string;
    }
  | {
      type: "service_account";
      keyFile: string;
      clientEmail?: string;
      scopes: string[];
    };

function sanitizeProfile(name: string): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(name)) {
    throw new Error(`Invalid profile name "${name}". Use alphanumeric, '.', '_', or '-'.`);
  }
  return name;
}

export async function getActiveProfileName(explicit?: string): Promise<string> {
  if (explicit) return sanitizeProfile(explicit);
  if (process.env.GXC_PROFILE) return sanitizeProfile(process.env.GXC_PROFILE);
  try {
    const saved = (await readFile(ACTIVE_PROFILE_FILE, "utf8")).trim();
    if (saved) return sanitizeProfile(saved);
  } catch {
    // default
  }
  return DEFAULT_PROFILE;
}

function getProfilePath(profile: string): string {
  return join(PROFILES_DIR, `${sanitizeProfile(profile)}.json`);
}

async function readJsonIfExists<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

async function readProfileCreds(
  profile: string,
): Promise<{ creds: StoredCredentials; file: string } | null> {
  const file = getProfilePath(profile);
  const creds = await readJsonIfExists<StoredCredentials>(file);
  if (creds) return { creds, file };
  if (profile === DEFAULT_PROFILE) {
    const legacy = await readJsonIfExists<StoredCredentials>(LEGACY_CREDS_FILE);
    if (legacy) return { creds: legacy, file: LEGACY_CREDS_FILE };
  }
  return null;
}

async function writeSecretJson(path: string, data: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
}

export async function parseOAuthClientFile(filePath: string): Promise<OAuthClientConfig> {
  const raw = JSON.parse(await readFile(resolve(filePath), "utf8")) as Record<string, unknown>;
  const section = (raw.installed ?? raw.web ?? raw) as Record<string, unknown>;
  const clientId = String(section.client_id ?? section.clientId ?? "");
  const clientSecret = String(section.client_secret ?? section.clientSecret ?? "");
  if (!clientId || !clientSecret) {
    throw new Error("Invalid OAuth client JSON: missing client_id or client_secret.");
  }
  return { clientId, clientSecret };
}

export async function setupOAuthClient(filePath: string) {
  const client = await parseOAuthClientFile(filePath);
  await writeSecretJson(CLIENT_FILE, client);
  return { saved: CLIENT_FILE, clientId: client.clientId };
}

export async function useProfile(profile: string) {
  const clean = sanitizeProfile(profile);
  const found = await readProfileCreds(clean);
  if (!found) {
    throw new Error(
      `Profile "${clean}" does not exist. Authenticate first with --profile ${clean}.`,
    );
  }
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(ACTIVE_PROFILE_FILE, `${clean}\n`, "utf8");
  return { activeProfile: clean, type: found.creds.type };
}

export async function listProfiles() {
  const active = await getActiveProfileName();
  const names = new Set<string>();
  try {
    const files = await readdir(PROFILES_DIR);
    for (const f of files) {
      if (f.endsWith(".json")) names.add(f.slice(0, -5));
    }
  } catch {
    // profiles dir not created yet
  }
  if (await readJsonIfExists<StoredCredentials>(LEGACY_CREDS_FILE)) {
    names.add(DEFAULT_PROFILE);
  }

  const items: Array<Record<string, unknown>> = [];
  for (const name of [...names].sort()) {
    const found = await readProfileCreds(name);
    if (!found) continue;
    items.push({
      profile: name,
      active: name === active,
      type: found.creds.type,
      ...(found.creds.type === "service_account" ? { clientEmail: found.creds.clientEmail } : {}),
      ...(found.creds.type === "oauth" && found.creds.email ? { email: found.creds.email } : {}),
      scopes: found.creds.scopes,
    });
  }
  return { activeProfile: active, profiles: items };
}

export async function registerServiceAccount(
  keyPath: string,
  scopes?: string[],
  profileName?: string,
) {
  const profile = await getActiveProfileName(profileName);
  const absPath = resolve(keyPath);
  const raw = JSON.parse(await readFile(absPath, "utf8")) as Record<string, unknown>;
  if (raw.type !== "service_account" || !raw.private_key || !raw.client_email) {
    throw new Error("Invalid service account key JSON.");
  }
  const creds: StoredCredentials = {
    type: "service_account",
    keyFile: absPath,
    clientEmail: String(raw.client_email),
    scopes: scopes && scopes.length > 0 ? scopes : [DEFAULT_SCOPE],
  };
  await writeSecretJson(getProfilePath(profile), creds);
  return {
    authenticated: true,
    profile,
    type: "service_account",
    clientEmail: creds.clientEmail,
    keyFile: absPath,
    scopes: creds.scopes,
  };
}

export async function loginWithOAuth(opts: {
  clientSecretFile?: string;
  scopes?: string[];
  noBrowser?: boolean;
  profile?: string;
}) {
  const profile = await getActiveProfileName(opts.profile);
  let client: OAuthClientConfig | null = null;
  if (opts.clientSecretFile) {
    client = await parseOAuthClientFile(opts.clientSecretFile);
    await writeSecretJson(CLIENT_FILE, client);
  } else {
    client = await readJsonIfExists<OAuthClientConfig>(CLIENT_FILE);
  }

  if (!client) {
    throw new Error(
      "OAuth client is not configured. Run `ggl-c open oauth-personal` to download a Desktop OAuth JSON, then run `ggl-c auth login --client-secret <path>`.",
    );
  }

  const scopes = opts.scopes && opts.scopes.length > 0 ? opts.scopes : [DEFAULT_SCOPE];
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("hex");

  function escapeHtml(text: string): string {
    return text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  const { code, redirectUri } = await new Promise<{ code: string; redirectUri: string }>(
    (resolveAuth, rejectAuth) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const closeServer = () => {
        if (timer) clearTimeout(timer);
        server.close();
        server.closeAllConnections?.();
      };

      const server = createServer((req, res) => {
        try {
          const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
          if (reqUrl.pathname !== "/callback") {
            res.writeHead(404).end("Not Found");
            return;
          }
          const err = reqUrl.searchParams.get("error");
          const retState = reqUrl.searchParams.get("state");
          const authCode = reqUrl.searchParams.get("code");

          if (err) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end(`<h3>Authentication failed: ${escapeHtml(err)}</h3>`);
            closeServer();
            rejectAuth(new Error(`OAuth error: ${err}`));
            return;
          }
          if (!authCode || retState !== state) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end("<h3>Invalid OAuth callback state.</h3>");
            closeServer();
            rejectAuth(new Error("Invalid OAuth callback state."));
            return;
          }

          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<h3>ggl-c authentication succeeded. You can close this tab.</h3>");
          closeServer();
          resolveAuth({ code: authCode, redirectUri });
        } catch (e) {
          closeServer();
          rejectAuth(e);
        }
      });

      timer = setTimeout(() => {
        closeServer();
        rejectAuth(new Error("OAuth login timed out after 5 minutes."));
      }, 300_000);
      timer.unref();

      let redirectUri = "";
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          closeServer();
          rejectAuth(new Error("Failed to bind local OAuth callback server."));
          return;
        }
        redirectUri = `http://127.0.0.1:${addr.port}/callback`;
        const authUrl = new URL(AUTH_URL);
        authUrl.searchParams.set("client_id", client.clientId);
        authUrl.searchParams.set("redirect_uri", redirectUri);
        authUrl.searchParams.set("response_type", "code");
        authUrl.searchParams.set("scope", scopes.join(" "));
        authUrl.searchParams.set("include_granted_scopes", "true");
        authUrl.searchParams.set("access_type", "offline");
        authUrl.searchParams.set("prompt", "consent");
        authUrl.searchParams.set("state", state);
        authUrl.searchParams.set("code_challenge", challenge);
        authUrl.searchParams.set("code_challenge_method", "S256");

        process.stderr.write(`Open this URL to authenticate:\n${authUrl.toString()}\n`);
        if (!opts.noBrowser) {
          launchBrowser(authUrl.toString());
        }
      });

      server.on("error", (err) => {
        closeServer();
        rejectAuth(err);
      });
    },
  );

  const tokenRes = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
      code_verifier: verifier,
    }),
  });

  const tokenJson = (await tokenRes.json()) as Record<string, unknown>;
  if (!tokenRes.ok || !tokenJson.access_token) {
    throw new Error(`Token exchange failed: ${JSON.stringify(tokenJson)}`);
  }

  const expiresIn = Number(tokenJson.expires_in ?? 3600);
  let email: string | undefined;
  try {
    const infoRes = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(String(tokenJson.access_token))}`,
    );
    if (infoRes.ok) {
      const info = (await infoRes.json()) as { email?: string };
      if (info.email) email = info.email;
    }
  } catch {
    // optional email lookup
  }

  const creds: StoredCredentials = {
    type: "oauth",
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    refreshToken: String(tokenJson.refresh_token ?? ""),
    accessToken: String(tokenJson.access_token),
    expiresAt: Date.now() + expiresIn * 1000,
    scopes,
    ...(email ? { email } : {}),
  };
  await writeSecretJson(getProfilePath(profile), creds);

  return {
    authenticated: true,
    profile,
    type: "oauth",
    ...(email ? { email } : {}),
    scopes,
    hasRefreshToken: Boolean(creds.refreshToken),
    expiresAt: new Date(creds.expiresAt).toISOString(),
  };
}

export async function logoutAuth(profileName?: string) {
  const profile = await getActiveProfileName(profileName);
  const found = await readProfileCreds(profile);
  if (found?.creds.type === "oauth" && (found.creds.refreshToken || found.creds.accessToken)) {
    try {
      await fetch(REVOKE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: found.creds.refreshToken || found.creds.accessToken }),
      });
    } catch {
      // ignore network errors on revoke
    }
  }
  await rm(getProfilePath(profile), { force: true });
  if (profile === DEFAULT_PROFILE) {
    await rm(LEGACY_CREDS_FILE, { force: true });
  }
  return { loggedOut: true, profile };
}

export async function getAuthStatus(profileName?: string) {
  if (process.env.GXC_ACCESS_TOKEN) {
    return { authenticated: true, source: "env:GXC_ACCESS_TOKEN" };
  }
  const profile = await getActiveProfileName(profileName);
  const found = await readProfileCreds(profile);
  if (found?.creds.type === "oauth") {
    return {
      authenticated: true,
      profile,
      source: found.file,
      type: "oauth",
      ...(found.creds.email ? { email: found.creds.email } : {}),
      clientId: found.creds.clientId,
      scopes: found.creds.scopes,
      expiresAt: new Date(found.creds.expiresAt).toISOString(),
      expired: found.creds.expiresAt <= Date.now(),
    };
  }
  if (found?.creds.type === "service_account") {
    return {
      authenticated: true,
      profile,
      source: found.file,
      type: "service_account",
      clientEmail: found.creds.clientEmail,
      keyFile: found.creds.keyFile,
      scopes: found.creds.scopes,
    };
  }
  return {
    authenticated: false,
    profile,
    fallback: "Application Default Credentials (ADC)",
    hint: "Run `ggl-c auth login --client-secret <file>` or `ggl-c auth service-account <key.json>`.",
  };
}

export async function impersonateServiceAccount(
  baseToken: string,
  targetServiceAccount: string,
  scopes: string[] = [DEFAULT_SCOPE],
): Promise<string> {
  const url = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(targetServiceAccount)}:generateAccessToken`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${baseToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ scope: scopes }),
  });
  const json = (await res.json()) as { accessToken?: string; error?: { message?: string } };
  if (!res.ok || !json.accessToken) {
    throw new Error(
      `Service account impersonation failed for "${targetServiceAccount}": ${json.error?.message ?? res.status}`,
    );
  }
  return json.accessToken;
}

export async function getServiceAccountKey(
  profileName?: string,
): Promise<{ clientEmail: string; privateKey: string } | null> {
  const profile = await getActiveProfileName(profileName);
  const found = await readProfileCreds(profile);
  if (found?.creds.type !== "service_account") return null;
  const raw = JSON.parse(await readFile(found.creds.keyFile, "utf8")) as {
    client_email?: string;
    private_key?: string;
  };
  if (!raw.client_email || !raw.private_key) return null;
  return { clientEmail: raw.client_email, privateKey: raw.private_key };
}

async function getBaseAccessToken(
  profileName?: string,
): Promise<{ token: string; scopes: string[] }> {
  if (process.env.GXC_ACCESS_TOKEN) {
    return { token: process.env.GXC_ACCESS_TOKEN, scopes: [DEFAULT_SCOPE] };
  }

  const profile = await getActiveProfileName(profileName);
  const found = await readProfileCreds(profile);
  if (found?.creds.type === "oauth") {
    const creds = found.creds;
    if (creds.accessToken && creds.expiresAt - 60_000 > Date.now()) {
      return { token: creds.accessToken, scopes: creds.scopes };
    }
    if (!creds.refreshToken) {
      throw new Error(
        `OAuth token expired for profile "${profile}". Run \`ggl-c auth login --profile ${profile}\`.`,
      );
    }
    const res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        refresh_token: creds.refreshToken,
        grant_type: "refresh_token",
      }),
    });
    const json = (await res.json()) as Record<string, unknown>;
    if (!res.ok || !json.access_token) {
      throw new Error(
        `Failed to refresh OAuth token: ${JSON.stringify(json)}. Run \`ggl-c auth login\`.`,
      );
    }
    creds.accessToken = String(json.access_token);
    if (typeof json.refresh_token === "string" && json.refresh_token) {
      creds.refreshToken = json.refresh_token;
    }
    creds.expiresAt = Date.now() + Number(json.expires_in ?? 3600) * 1000;
    await writeSecretJson(found.file, creds);
    return { token: creds.accessToken, scopes: creds.scopes };
  }

  if (found?.creds.type === "service_account") {
    const saAuth = new GoogleAuth({ keyFilename: found.creds.keyFile, scopes: found.creds.scopes });
    const token = await saAuth.getAccessToken();
    if (!token) throw new Error("Failed to obtain token from registered service account key.");
    return { token, scopes: found.creds.scopes };
  }

  const adcAuth = new GoogleAuth({ scopes: [DEFAULT_SCOPE] });
  const token = await adcAuth.getAccessToken();
  if (!token) {
    throw new Error(
      "Not authenticated. Run `ggl-c auth login --client-secret <file>` or `ggl-c auth service-account <key.json>`.",
    );
  }
  return { token, scopes: [DEFAULT_SCOPE] };
}

export async function getAccessToken(
  profileName?: string,
  opts: { impersonateServiceAccount?: string } = {},
): Promise<string> {
  const base = await getBaseAccessToken(profileName);
  const targetSa = opts.impersonateServiceAccount ?? process.env.GXC_IMPERSONATE_SERVICE_ACCOUNT;
  if (targetSa) {
    return impersonateServiceAccount(base.token, targetSa, base.scopes);
  }
  return base.token;
}
