import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { GoogleAuth } from "google-auth-library";
import { launchBrowser } from "./open.js";

const CONFIG_DIR = join(homedir(), ".config", "gxc");
const CLIENT_FILE = join(CONFIG_DIR, "oauth-client.json");
const CREDS_FILE = join(CONFIG_DIR, "credentials.json");

const DEFAULT_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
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
    }
  | {
      type: "service_account";
      keyFile: string;
      clientEmail?: string;
      scopes: string[];
    };

async function readJsonIfExists<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

async function writeSecretJson(path: string, data: unknown): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true });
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

export async function registerServiceAccount(keyPath: string, scopes?: string[]) {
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
  await writeSecretJson(CREDS_FILE, creds);
  return {
    authenticated: true,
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
}) {
  let client: OAuthClientConfig | null = null;
  if (opts.clientSecretFile) {
    client = await parseOAuthClientFile(opts.clientSecretFile);
    await writeSecretJson(CLIENT_FILE, client);
  } else {
    client = await readJsonIfExists<OAuthClientConfig>(CLIENT_FILE);
  }

  if (!client) {
    throw new Error(
      "OAuth client is not configured. Run `gxc open oauth-personal` to download a Desktop OAuth JSON, then run `gxc auth login --client-secret <path>`."
    );
  }

  const scopes = opts.scopes && opts.scopes.length > 0 ? opts.scopes : [DEFAULT_SCOPE];
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("hex");

  const { code, redirectUri } = await new Promise<{ code: string; redirectUri: string }>(
    (resolveAuth, rejectAuth) => {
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
            res.end(`<h3>Authentication failed: ${err}</h3>`);
            server.close();
            rejectAuth(new Error(`OAuth error: ${err}`));
            return;
          }
          if (!authCode || retState !== state) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end("<h3>Invalid OAuth callback state.</h3>");
            server.close();
            rejectAuth(new Error("Invalid OAuth callback state."));
            return;
          }

          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<h3>gxc authentication succeeded. You can close this tab.</h3>");
          server.close();
          resolveAuth({ code: authCode, redirectUri });
        } catch (e) {
          server.close();
          rejectAuth(e);
        }
      });

      let redirectUri = "";
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          server.close();
          rejectAuth(new Error("Failed to bind local OAuth callback server."));
          return;
        }
        redirectUri = `http://127.0.0.1:${addr.port}/callback`;
        const authUrl = new URL(AUTH_URL);
        authUrl.searchParams.set("client_id", client.clientId);
        authUrl.searchParams.set("redirect_uri", redirectUri);
        authUrl.searchParams.set("response_type", "code");
        authUrl.searchParams.set("scope", scopes.join(" "));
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

      server.on("error", rejectAuth);
    }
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
  const creds: StoredCredentials = {
    type: "oauth",
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    refreshToken: String(tokenJson.refresh_token ?? ""),
    accessToken: String(tokenJson.access_token),
    expiresAt: Date.now() + expiresIn * 1000,
    scopes,
  };
  await writeSecretJson(CREDS_FILE, creds);

  return {
    authenticated: true,
    type: "oauth",
    scopes,
    hasRefreshToken: Boolean(creds.refreshToken),
    expiresAt: new Date(creds.expiresAt).toISOString(),
  };
}

export async function logoutAuth() {
  const creds = await readJsonIfExists<StoredCredentials>(CREDS_FILE);
  if (creds?.type === "oauth" && (creds.refreshToken || creds.accessToken)) {
    try {
      await fetch(REVOKE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: creds.refreshToken || creds.accessToken }),
      });
    } catch {
      // ignore network errors on revoke
    }
  }
  await rm(CREDS_FILE, { force: true });
  return { loggedOut: true };
}

export async function getAuthStatus() {
  if (process.env.GXC_ACCESS_TOKEN) {
    return { authenticated: true, source: "env:GXC_ACCESS_TOKEN" };
  }
  const creds = await readJsonIfExists<StoredCredentials>(CREDS_FILE);
  if (creds?.type === "oauth") {
    return {
      authenticated: true,
      source: CREDS_FILE,
      type: "oauth",
      clientId: creds.clientId,
      scopes: creds.scopes,
      expiresAt: new Date(creds.expiresAt).toISOString(),
      expired: creds.expiresAt <= Date.now(),
    };
  }
  if (creds?.type === "service_account") {
    return {
      authenticated: true,
      source: CREDS_FILE,
      type: "service_account",
      clientEmail: creds.clientEmail,
      keyFile: creds.keyFile,
      scopes: creds.scopes,
    };
  }
  return {
    authenticated: false,
    fallback: "Application Default Credentials (ADC)",
    hint: "Run `gxc auth login --client-secret <file>` or `gxc auth service-account <key.json>`.",
  };
}

export async function getAccessToken(): Promise<string> {
  // 1. Explicit env token
  if (process.env.GXC_ACCESS_TOKEN) {
    return process.env.GXC_ACCESS_TOKEN;
  }

  // 2. Standalone gxc stored credentials (no gcloud required)
  const creds = await readJsonIfExists<StoredCredentials>(CREDS_FILE);
  if (creds?.type === "oauth") {
    if (creds.accessToken && creds.expiresAt - 60_000 > Date.now()) {
      return creds.accessToken;
    }
    if (!creds.refreshToken) {
      throw new Error("OAuth token expired and no refresh token is stored. Run `gxc auth login`.");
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
      throw new Error(`Failed to refresh OAuth token: ${JSON.stringify(json)}. Run \`gxc auth login\`.`);
    }
    creds.accessToken = String(json.access_token);
    creds.expiresAt = Date.now() + Number(json.expires_in ?? 3600) * 1000;
    await writeSecretJson(CREDS_FILE, creds);
    return creds.accessToken;
  }

  if (creds?.type === "service_account") {
    const saAuth = new GoogleAuth({ keyFilename: creds.keyFile, scopes: creds.scopes });
    const token = await saAuth.getAccessToken();
    if (!token) throw new Error("Failed to obtain token from registered service account key.");
    return token;
  }

  // 3. Fallback to ADC (GOOGLE_APPLICATION_CREDENTIALS / GCE metadata / gcloud ADC)
  const adcAuth = new GoogleAuth({ scopes: [DEFAULT_SCOPE] });
  const token = await adcAuth.getAccessToken();
  if (!token) {
    throw new Error(
      "Not authenticated. Run `gxc auth login --client-secret <file>` or `gxc auth service-account <key.json>`."
    );
  }
  return token;
}
