# ggl-c

Agentic CLI for Google Cloud, Google Workspace, Firebase, and Cloud Storage REST APIs powered by the Google API Discovery Service.

## Features

- **Dynamic Discovery**: Covers Google REST APIs directly from Google Discovery Documents (`<service>@<version>` supported) with local 24h caching (`~/.cache/gxc/discovery/`).
- **Raw HTTP Fallback**: `ggl-c raw <METHOD> <URL>` calls any Google REST API endpoint absent from Discovery using the same auth, `--dry-run`, and error hints.
- **Local FTS5 Command Search**: `ggl-c cli search "<intent>"` powered by Node.js built-in `node:sqlite`.
- **Compact Schema Introspection**: `ggl-c schema <service> <resource...> <method>` expands `$ref` with depth & cycle guards.
- **Service Helpers**:
  - **Workspace (`ws`)**: `gmail send`, `drive export`, `drive upload`
  - **Firebase (`fb`)**: `firestore get/set`, `fcm send`
  - **Cloud Storage (`gcs`)**: `ls`, `cp` (8 MiB resumable upload & recursive parallel copy), `rm`, `cat`
  - **Secret Manager (`secret`)**: `get` / `set` with automatic Base64 decode/encode
  - **BigQuery (`bq`)**: `query` with typed JSON row flattening
- **Agent-Friendly I/O**: Strict `stdout` (JSON by default, or `--format json|table|csv`) / `stderr` (diagnostics & structured error hints) separation, `--dry-run`, `--fields`, `--max-bytes`, `--page-all` (NDJSON), and `--wait` (LRO polling).
- **Media Transfer**: `--upload <file>` (simple / multipart) and `--download <file>` (`alt=media`).
- **Project Config**: TypeScript-native `gxc.config.ts` with `--env` switching for default `project`, `location`, and `zone`.
- **Console Shortcuts**: `ggl-c open <target>` opens Google Cloud / Firebase Console pages directly in the browser.
- **Agent Skills Installer**: `ggl-c skills install --dir <path>` copies the bundled `SKILL.md` for AI agents.
- **Zero-Dep MCP Server**: `ggl-c mcp [--read-only]` exposes `gxc_search`, `gxc_schema`, `gxc_call`, and `gxc_raw` over stdio JSON-RPC 2.0.

## Requirements

- Node.js 22+
- No `gcloud` required — authenticate directly via `ggl-c auth login` (OAuth 2.0 + PKCE) or `ggl-c auth service-account <key.json>` (ADC and `GXC_ACCESS_TOKEN` are also supported as fallbacks; credentials are stored under `~/.config/gxc/`).

## Quick Start

```bash
pnpm add -g ggl-c
# or from source:
pnpm install
pnpm run build
pnpm link --global

# Authenticate without gcloud (browser OAuth or service account)
ggl-c open oauth-personal
ggl-c auth login --client-secret ./client_secret.json --bundle gcp,workspace-readonly
# or: ggl-c auth service-account ./service-account-key.json
ggl-c auth status

# Index Workspace & Firebase APIs
ggl-c cli index --workspace
ggl-c cli index --firebase

# Workspace helpers
ggl-c ws gmail send --to alice@example.com --subject "Hello" --body "Test" --dry-run
ggl-c ws drive export --file-id <id> --mime-type pdf --out ./doc.pdf --dry-run

# Firebase helpers
ggl-c fb firestore set --project my-proj --doc users/alice --body '{"name":"Alice","age":30}' --dry-run
ggl-c fb fcm send --project my-proj --topic news --title "Hi" --body "Hello" --dry-run

# Cloud Storage helpers (gs:// URI, resumable upload, recursive copy)
ggl-c gcs ls gs://my-bucket/assets/ --dry-run
ggl-c gcs cp ./dist gs://my-bucket/release/ --recursive --dry-run
ggl-c gcs cat gs://my-bucket/config.json --dry-run

# Secret Manager & BigQuery helpers
ggl-c secret get API_KEY --project my-proj --dry-run
ggl-c bq query "SELECT 1 AS n" --project my-proj --format table --dry-run

# Search commands (auto-indexes core Google Cloud services on first run)
ggl-c cli search "cloud run services"

# Inspect parameters & request body schema
ggl-c schema run projects locations services create

# Preview a request without executing
ggl-c run projects locations services list \
  --parent projects/my-project/locations/asia-northeast1 \
  --fields "services(name,uri)" \
  --dry-run

# Install agent skill
ggl-c skills install --dir ./.agents/skills
```

## Configuration (`gxc.config.ts`)

```ts
import { defineConfig } from "ggl-c";

export default defineConfig({
  project: "my-dev-project",
  location: "asia-northeast1",
  zone: "asia-northeast1-a",
  env: {
    prod: {
      project: "my-prod-project",
      location: "asia-northeast1",
    },
  },
});
```

## MCP Server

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
