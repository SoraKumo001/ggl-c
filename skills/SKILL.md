---
name: ggl-c
description: Operate Google Cloud, Google Workspace, Firebase, Cloud Storage, Secret Manager, and BigQuery REST APIs via the ggl-c CLI. Use when inspecting, creating, updating, or deleting Google resources.
---

# Using ggl-c (Google Agentic CLI)

Always follow this workflow:

1. **Use built-in service helpers first when available**:
   - **Workspace**: `ggl-c ws gmail send`, `ggl-c ws drive export`, `ggl-c ws drive upload`
   - **Firebase**: `ggl-c fb firestore get|set`, `ggl-c fb fcm send`
   - **Cloud Storage**: `ggl-c gcs ls|cp|rm|cat` (supports `gs://` URIs, `--recursive`, `--resumable`)
   - **Secret Manager**: `ggl-c secret get|set` (auto Base64 decode/encode)
   - **BigQuery**: `ggl-c bq query "<SQL>"` (flattens rows into typed JSON objects)
2. **Discover other API commands**: Run `ggl-c cli search "<intent>"` (add `--service <name>` to narrow results). If a service is missing, run `ggl-c cli index <service>` (or `--workspace` / `--firebase` / `--all-defaults`).
3. **Inspect parameters & body**: Run `ggl-c schema <service> <resource...> <method>` before calling any unfamiliar or mutating endpoint.
4. **Preview mutations**: For `POST`, `PUT`, `PATCH`, or `DELETE` requests, run with `--dry-run` first to verify the URL and JSON body.
5. **Minimize output tokens**: Pass `--fields` on list/get commands (e.g. `--fields "items(name,status)"`) and use `--max-bytes <N>` if responses may be large. Use `--format json|table|csv` when human-readable tables or CSV are preferred.
6. **Wait for LROs when needed**: Pass `--wait` on mutating endpoints that return a Google Cloud Operation.
7. **Open Console pages for UI-only steps**: For OAuth consent screen or OAuth client ID setup (no public REST API), run `ggl-c open oauth --project <id>` or `ggl-c open oauth-personal`.
8. **Pin API versions or use raw fallback**: Use `<service>@<version>` (e.g. `iam@v1`) for non-default API versions, or `ggl-c raw <METHOD> <URL>` for endpoints absent from Google Discovery.
9. **Parse stdout cleanly**: `ggl-c` writes structured output (JSON by default) strictly to `stdout` and diagnostics/errors to `stderr`.
