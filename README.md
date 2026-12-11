# gxc

Agentic CLI for Google Cloud REST APIs powered by the Google API Discovery Service.

## Features

- **Dynamic Discovery**: Covers Google Cloud REST APIs directly from Google Discovery Documents (`<service>@<version>` supported) with local 24h caching (`~/.cache/gxc/discovery/`).
- **Raw HTTP Fallback**: `gxc raw <METHOD> <URL>` calls any Google REST API endpoint absent from Discovery using the same auth, `--dry-run`, and error hints.
- **Local FTS5 Command Search**: `gxc cli search "<intent>"` powered by Node.js built-in `node:sqlite`.
- **Compact Schema Introspection**: `gxc schema <service> <resource...> <method>` expands `$ref` with depth & cycle guards.
- **Agent-Friendly I/O**: Strict `stdout` (JSON only) / `stderr` (diagnostics & structured error hints) separation, `--dry-run`, `--fields`, `--page-all` (NDJSON), and `--wait` (LRO polling).
- **Media Transfer**: `--upload <file>` (simple / multipart) and `--download <file>` (`alt=media`).
- **Project Config**: TypeScript-native `gxc.config.ts` with `--env` switching for default `project`, `location`, and `zone`.
- **Console Shortcuts**: `gxc open <target>` opens Google Cloud Console pages (such as OAuth setup) directly in the browser.
- **Zero-Dep MCP Server**: `gxc mcp` exposes `gxc_search`, `gxc_schema`, and `gxc_call` over stdio JSON-RPC 2.0.

## Requirements

- Node.js 22+
- No `gcloud` required — authenticate directly via `gxc auth login` (OAuth 2.0 + PKCE) or `gxc auth service-account <key.json>` (ADC and `GXC_ACCESS_TOKEN` are also supported as fallbacks)

## Quick Start

```bash
pnpm add -g ggl-c
# or from source:
pnpm install
pnpm run build
pnpm link --global

# Authenticate without gcloud (browser OAuth or service account)
gxc open oauth-personal
gxc auth login --client-secret ./client_secret.json --bundle gcp,workspace-readonly
# or: gxc auth service-account ./service-account-key.json
gxc auth status

# Index Workspace APIs (gmail, drive, calendar, sheets, docs, slides, tasks, people, forms)
gxc cli index --workspace

# Workspace helpers
gxc ws gmail send --to alice@example.com --subject "Hello" --body "Test" --dry-run
gxc ws drive export --file-id <id> --mime-type pdf --out ./doc.pdf --dry-run

# Firebase indexing & helpers
gxc cli index --firebase
gxc fb firestore set --project my-proj --doc users/alice --body '{"name":"Alice","age":30}' --dry-run
gxc fb fcm send --project my-proj --topic news --title "Hi" --body "Hello" --dry-run

# Cloud Storage helpers (gs:// URI, resumable upload, recursive copy)
gxc gcs ls gs://my-bucket/assets/ --dry-run
gxc gcs cp ./dist gs://my-bucket/release/ --recursive --dry-run
gxc gcs cat gs://my-bucket/config.json --dry-run

# Search commands (auto-indexes core Google Cloud services on first run)
gxc cli search "cloud run services"

# Inspect parameters & request body schema
gxc schema run projects locations services create

# Preview a request without executing
gxc run projects locations services list \
  --parent projects/my-project/locations/asia-northeast1 \
  --fields "services(name,uri)" \
  --dry-run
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
    "gxc": {
      "command": "gxc",
      "args": ["mcp"]
    }
  }
}
```
