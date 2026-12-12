# ggl-c

[![npm version](https://img.shields.io/npm/v/ggl-c.svg)](https://www.npmjs.com/package/ggl-c)
[![CI](https://github.com/SoraKumo001/ggl-c/actions/workflows/ci.yml/badge.svg)](https://github.com/SoraKumo001/ggl-c/actions/workflows/ci.yml)
[![Release](https://github.com/SoraKumo001/ggl-c/actions/workflows/release.yml/badge.svg)](https://github.com/SoraKumo001/ggl-c/actions/workflows/release.yml)
[![Node.js](https://img.shields.io/node/v/ggl-c.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

An agentic, zero-`gcloud` CLI and MCP server for **Google Cloud**, **Google Workspace**, **Firebase**, and **Cloud Storage** REST APIs, powered by the Google API Discovery Service.

## Why `ggl-c`?

- **No `gcloud` required**: Built-in OAuth 2.0 + PKCE browser login and Service Account JWT auth (with ADC and `GXC_ACCESS_TOKEN` fallbacks).
- **Covers 300+ Google REST APIs**: Dynamically resolves endpoints from Google Discovery Documents (`<service>@<version>` supported) with 24-hour local caching (`~/.cache/gxc/discovery/`).
- **Ergonomic Service Helpers**: Built-in shortcuts for Cloud Storage (`gcs`), BigQuery (`bq`), Secret Manager (`secret`), Workspace (`ws`), and Firebase (`fb`).
- **Human & Agent Friendly**: Outputs clean JSON by default, or switch to `--format table` / `--format csv` for human inspection. Includes `--dry-run` previews, `--fields` projection, `--wait` LRO polling, and `--page-all` pagination.
- **Built-in MCP Server**: Expose Google API search, schema inspection, and execution over stdio JSON-RPC 2.0 (`ggl-c mcp`).

## Quick Start

Requires **Node.js 22+**.

### Run without installing (`npx` / `pnpm dlx`)

```bash
npx ggl-c --version
npx ggl-c --help
npx ggl-c cli search "cloud run services"
# or with pnpm:
pnpm dlx ggl-c --version
```

### Global install (recommended for daily use)

```bash
npm install -g ggl-c
# or with pnpm:
pnpm add -g ggl-c

# Verify
ggl-c --version
ggl-c --help
```

### Build from source

```bash
pnpm install
pnpm run build
pnpm link --global
```

## Authentication

`ggl-c` works without `gcloud`. Credentials are stored locally under `~/.config/gxc/`, and you can manage multiple named profiles via `--profile <name>`.

### Which JSON file do I have?

Google Cloud issues two different JSON credential files — make sure to use the matching command:

| JSON File | Top-level JSON key | Command | Typical Use |
| :--- | :--- | :--- | :--- |
| `client_secret_<id>.apps.googleusercontent.com.json` | `"installed"` / `"web"` | `ggl-c auth login --client-secret <file>` | Personal / interactive use (browser OAuth 2.0 + PKCE) |
| `<project>-<hash>.json` (Service Account Key) | `"type": "service_account"` | `ggl-c auth service-account <file>` | CI/CD, servers, headless automation |

> Passing an OAuth `client_secret_*.json` to `auth service-account` will return `Invalid service account key JSON.` — use `ggl-c auth login --client-secret <file>` instead.

### Option 1: Browser OAuth 2.0 (Desktop Client — Recommended for Local Use)

1. **Open Google Auth Platform in your browser**:
   ```bash
   # Opens Google Auth Platform (Personal mode)
   ggl-c open oauth-personal
   # Or open OAuth clients directly for a specific project:
   ggl-c open oauth-clients --project my-proj
   ```
2. **Complete the web console setup**:
   - **Select a project**: Choose an existing Google Cloud project from the top bar (or click **New Project** to create one).
   - **Branding / Overview** (first time only — click **Get started**):
     - **App name**: Any name (e.g., `ggl-c CLI`)
     - **User support email**: Select your email address
     - **Audience**: Select **External** for personal Gmail accounts (or **Internal** if using a Google Workspace organization)
     - **Contact Information**: Enter your email address, accept the policy, and click **Create**
   - **Add Test users** (required while **External** app is in **Testing** mode):
     - Open **Audience** in the left menu → **Test users** → **Add users** → add the Google account email you plan to log in with. *(Without this, browser login fails with `Error 403: access_denied`.)*
   - **Create the OAuth Client**:
     - Open **Clients** in the left menu → **Create client**
     - **Application type**: Select **Desktop app** *(do not select Web application)*
     - **Name**: Any name (e.g., `ggl-c Desktop`)
     - Click **Create** → **Download JSON** (`client_secret_<id>.apps.googleusercontent.com.json`)
3. **Log in with the downloaded JSON** and choose the scope bundles you need:
   ```bash
   ggl-c auth login \
     --client-secret "./client_secret_xxxx.apps.googleusercontent.com.json" \
     --bundle gcp
   ```
   - The client secret is saved locally after the first login (or via `ggl-c auth setup <file>`), so future logins only need `ggl-c auth login --bundle gcp,workspace-readonly`.
   - When the browser asks for consent, you may see a *"Google hasn't verified this app"* warning for your own Testing app — click **Continue** to proceed.
   - In headless / SSH environments, pass `--no-browser` to print the authorization URL instead of launching a browser.
   - Tokens refresh automatically using the stored refresh token.

### Option 2: Service Account Key (CI / Automation)

1. **Open Service Accounts in Google Cloud Console**:
   ```bash
   ggl-c open serviceaccounts --project my-proj
   ```
2. **Create a service account and JSON key in the web console**:
   - Click **+ Create service account** (or select an existing one).
   - **Service account details**: Enter a **Service account name** (e.g., `ggl-c-automation`) and click **Create and continue**.
   - **Permissions (optional)**: Select the IAM role(s) required for your tasks (e.g., `Viewer`, `Storage Object Admin`, `Secret Manager Secret Accessor`) and click **Done**.
   - Click the service account email → open the **Keys** tab → **Add key** → **Create new key** → select **JSON** → **Create**.
   - The downloaded JSON file contains `"type": "service_account"` and `"private_key"`.
3. **Register the key with `ggl-c`**:
   ```bash
   ggl-c auth service-account ./service-account-key.json --bundle gcp
   ```
   You can also save it under a named profile:
   ```bash
   ggl-c auth service-account ./prod-sa.json --profile prod --bundle gcp
   ```

### Scope Bundles

Combine multiple bundles with commas (`--bundle gcp,workspace-readonly,firebase`), or pass custom OAuth scope URLs via `--scopes s1,s2`. Run `ggl-c auth bundles` to inspect the exact URLs.

| Bundle | Access |
| :--- | :--- |
| `gcp` | Google Cloud Platform (`cloud-platform`) |
| `firebase` | Firebase + Google Cloud Platform |
| `workspace-readonly` | Read-only Gmail, Drive, Calendar, Sheets, Docs, Slides, Tasks, Contacts, Forms |
| `workspace` | Read/write Gmail (send/modify), Drive, Calendar, Sheets, Docs, Slides, Tasks, Contacts, Forms |
| `searchconsole` | Google Search Console (`webmasters`) |

### Managing Profiles & Fallback Auth

```bash
ggl-c auth status               # Check active profile, type, scopes, and token expiry
ggl-c auth list                 # List all saved profiles
ggl-c auth use prod             # Switch default active profile
ggl-c auth logout               # Remove active profile credentials (add --profile <name> to target another)
```

> **Fallback auth**: If no profile is configured, `ggl-c` falls back to `GXC_ACCESS_TOKEN` (environment variable) or Application Default Credentials (ADC / `GOOGLE_APPLICATION_CREDENTIALS`).

## Common Global Flags

| Flag | Description |
| :--- | :--- |
| `--format <json\|table\|csv>` | Output format (`json` by default; `table` and `csv` are great for human reading) |
| `--dry-run` | Preview HTTP method, URL, headers, and body without executing |
| `--project <id>` | Override default GCP / Firebase project ID |
| `--location <loc>` | Override default region/location (e.g., `asia-northeast1`) |
| `--env <name>` | Select environment block from `gxc.config.ts` |
| `--profile <name>` | Use a specific auth profile for this command |
| `--fields <expr>` | Partial response projection (e.g., `"items(name,status)"`) |
| `--max-bytes <N>` | Truncate output exceeding `N` bytes (also via `GXC_MAX_BYTES`) |
| `--quota-project <id>` | Set `X-Goog-User-Project` header (`--no-quota-project` to disable) |
| `--impersonate-service-account <email>` | Impersonate a target Service Account via IAM Credentials API |
| `--http-timeout <sec>` | Per-request HTTP timeout in seconds (default 60; also `GXC_HTTP_TIMEOUT`) |
| `--wait` | Poll Long-Running Operations (LROs) until completion |
| `--page-all` | Fetch all pages and stream as NDJSON |

## Service Helpers

### Cloud Storage (`gcs`)

Supports `gs://` URIs, recursive directory transfers, parallel uploads, and automatic 8 MiB chunked resumable uploads.

```bash
# List buckets or objects
ggl-c gcs ls --project my-proj --format table
ggl-c gcs ls gs://my-bucket/assets/ --format table

# Upload / download files or directories
ggl-c gcs cp ./app.js gs://my-bucket/app.js
ggl-c gcs cp ./dist gs://my-bucket/release/ --recursive --concurrency 4
ggl-c gcs cp ./large.zip gs://my-bucket/large.zip --resumable
ggl-c gcs cp gs://my-bucket/app.js ./downloaded.js

# Server-side copy between buckets
ggl-c gcs cp gs://src-bucket/a.txt gs://dst-bucket/a.txt

# Print object contents, inspect metadata, create/delete buckets, or generate V4 signed URLs
ggl-c gcs cat gs://my-bucket/config.json
ggl-c gcs stat gs://my-bucket/config.json
ggl-c gcs rm gs://my-bucket/old.txt
ggl-c gcs rm gs://my-bucket/tmp/ --recursive --dry-run
ggl-c gcs mb gs://my-new-bucket --project my-proj --location asia-northeast1
ggl-c gcs rb gs://my-old-bucket
ggl-c gcs sign-url gs://my-bucket/report.pdf --expires 3600
```

### BigQuery (`bq`)

Executes Standard SQL and flattens BigQuery's `{ schema, rows: [{ f: [{ v }] }] }` response into typed JSON objects.

```bash
ggl-c bq query "SELECT name, count FROM my_dataset.users LIMIT 10" \
  --project my-proj \
  --location US \
  --format table

# Estimate bytes scanned without executing (BigQuery dryRun)
ggl-c bq query "SELECT * FROM my_dataset.events" --project my-proj --estimate

# Browse datasets, tables, and schemas
ggl-c bq datasets --project my-proj --format table
ggl-c bq tables my_dataset --project my-proj --format table
ggl-c bq schema my_dataset.users --project my-proj

# Export query results as CSV
ggl-c bq query "SELECT id, email FROM my_dataset.users" --format csv > users.csv
```

### Secret Manager (`secret`)

Automatically handles Base64 decoding on `get` and encoding on `set` (creates the secret automatically if missing).

```bash
# List secrets or inspect versions
ggl-c secret list --project my-proj --format table
ggl-c secret versions API_KEY --project my-proj --format table

# Read latest (or specific) secret version
ggl-c secret get API_KEY --project my-proj
ggl-c secret get API_KEY --version 2 --project my-proj

# Add a new secret version (inline, @file, or stdin -)
ggl-c secret set API_KEY --value "super-secret-value" --project my-proj
ggl-c secret set API_KEY --value @./secret.txt --project my-proj
ggl-c secret delete OLD_KEY --project my-proj --dry-run
```

### Google Workspace (`ws`)

Requires `workspace` or `workspace-readonly` scope bundle.

```bash
# List, read, or send emails via Gmail
ggl-c ws gmail list --query "is:unread" --max-results 10 --format table
ggl-c ws gmail read <message-id>
ggl-c ws gmail send \
  --to alice@example.com \
  --subject "Weekly Report" \
  --body "Hello Alice!"

# List, download, export, or upload files in Google Drive
ggl-c ws drive ls --folder <folder-id> --format table
ggl-c ws drive download --file-id <file-id> --out ./archive.zip
ggl-c ws drive export --file-id <file-id> --mime-type pdf --out ./report.pdf
ggl-c ws drive export --file-id <sheet-id> --mime-type csv --out ./data.csv
ggl-c ws drive upload --file ./notes.md --name "Notes.md" --folder <folder-id>

# Read/append Google Sheets and list upcoming Calendar events
ggl-c ws sheets get --id <spreadsheetId> --range "Sheet1!A1:D20"
ggl-c ws sheets append --id <spreadsheetId> --range "Sheet1!A1" --values '[["Alice",30]]'
ggl-c ws calendar list --days 7 --format table
```

### Firebase (`fb`)

Requires `firebase` (or `gcp`) scope bundle.

```bash
# Firestore document CRUD & structured queries (auto-converts JSON <-> Firestore Values)
ggl-c fb firestore get --project my-proj --doc users/alice
ggl-c fb firestore set --project my-proj --doc users/alice --body '{"name":"Alice","age":30}'
ggl-c fb firestore list --project my-proj --collection users --limit 20
ggl-c fb firestore query --project my-proj --collection users --where "age>=20" --order-by "age:desc"
ggl-c fb firestore delete --project my-proj --doc users/alice --dry-run

# Send a push notification via Firebase Cloud Messaging (FCM v1)
ggl-c fb fcm send --project my-proj --topic news --title "Release" --body "v1.0 is live!"
ggl-c fb fcm send --project my-proj --token <device-token> --title "Alert" --body "Check dashboard"
```

## Generic Discovery API Usage

Any Google REST API exposed via Google Discovery can be searched, inspected, and called directly.

### 1. Index & Search Commands

```bash
# List available APIs in Google Discovery
ggl-c services list --format table
ggl-c services list --all --format table   # include non-preferred versions

# Build local FTS5 search index (core GCP services are auto-indexed on first search)
ggl-c cli index --workspace
ggl-c cli index --firebase
ggl-c cli index --all-defaults
ggl-c cli index bigquery youtube         # index specific services

# Search commands by intent
ggl-c cli search "cloud run services" --limit 10
ggl-c cli search "list messages" --service gmail
```

### 2. Inspect Parameters & Request Schema

```bash
ggl-c schema run projects locations services create
ggl-c schema iam@v1 projects serviceAccounts create --depth 4
```

### 3. Execute Any Endpoint

```bash
# GET with --fields projection and --format table
ggl-c run projects locations services list \
  --parent projects/my-project/locations/asia-northeast1 \
  --fields "services(name,uri)" \
  --format table

# Pin a specific API version with <service>@<version>
ggl-c iam@v1 projects serviceAccounts list --name projects/my-project

# Pass JSON body inline, from file (@file), or from stdin (-)
ggl-c compute instances insert --project my-proj --zone asia-northeast1-a --body @vm.json --wait --dry-run
cat payload.json | ggl-c pubsub projects topics publish --topic projects/my-proj/topics/my-topic --body -

# Media upload / download on Discovery methods
ggl-c drive files create --upload ./photo.png --body '{"name":"photo.png"}'
ggl-c drive files get --fileId <id> --download ./photo.png
```

### 4. Raw HTTP Fallback

For Google REST endpoints absent from Discovery:

```bash
ggl-c raw GET "https://example.googleapis.com/v1/projects/my-proj/items" --dry-run
ggl-c raw POST "https://example.googleapis.com/v1/items" --body '{"name":"demo"}' --wait
```

## Console Shortcuts (`open`)

Quickly open Google Cloud / Firebase Console pages in your browser (pass `--print` to output the URL without opening):

```bash
ggl-c open oauth --project my-proj
ggl-c open oauth-personal
ggl-c open firebase --project my-proj
ggl-c open library --api run.googleapis.com --project my-proj
```

Available targets: `oauth`, `oauth-personal`, `oauth-clients`, `credentials`, `library`, `iam`, `serviceaccounts`, `billing`, `firebase`, `dashboard`.

## Configuration (`gxc.config.ts`)

Generate a starter config in the current directory:

```bash
ggl-c init --project my-dev-project --location asia-northeast1 --zone asia-northeast1-a
```

Example `gxc.config.ts`:

```ts
import { defineConfig } from "ggl-c";

export default defineConfig({
  project: "my-dev-project",
  location: "asia-northeast1",
  zone: "asia-northeast1-a",
  quotaProject: "my-billing-project",
  env: {
    prod: {
      project: "my-prod-project",
      location: "asia-northeast1",
    },
  },
});
```

Switch environments with `--env prod` (or `GXC_ENV=prod`).

## AI Agent Integration (MCP & Skills)

### MCP Server

`ggl-c mcp` starts a zero-dependency stdio JSON-RPC 2.0 MCP server exposing `gxc_search`, `gxc_schema`, `gxc_call`, `gxc_raw`, `gxc_gcs`, `gxc_bq`, `gxc_secret`, `gxc_workspace`, and `gxc_firebase`, plus MCP resources (`gxc://config`, `gxc://auth/status`, `gxc://skills/ggl-c`).

```json
{
  "mcpServers": {
    "ggl-c": {
      "command": "ggl-c",
      "args": ["mcp"]
    }
  }
}
```

Pass `--read-only` (`["mcp", "--read-only"]`) to block all non-GET/HEAD requests.

### Agent Skills

Install the bundled `SKILL.md` for Claude Code, Cursor, Gemini CLI, or other Agent Skills-compatible tools:

```bash
ggl-c skills install --dir ./.agents/skills
```

## Diagnostics & Shell Completion

```bash
ggl-c doctor                    # Check Node.js version, config, auth status, and cache/index health
ggl-c completion bash           # Generate shell completions (bash | zsh | fish | powershell)
```

## Cache & Environment Variables

- `GXC_ACCESS_TOKEN`: Bearer token fallback when no auth profile is active
- `GXC_ENV`: Default `--env` name from `gxc.config.ts`
- `GXC_MAX_BYTES`: Default `--max-bytes` output limit
- Clear Discovery & SQLite FTS5 caches (`~/.cache/gxc/`):
  ```bash
  ggl-c cache clear
  ```
