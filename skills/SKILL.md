---
name: gxc
description: Operate Google Cloud REST APIs via the gxc CLI. Use when inspecting, creating, updating, or deleting Google Cloud resources.
---

# Using gxc (Google Cloud Agentic CLI)

Always follow this workflow:

1. **Discover the command**: Run `gxc cli search "<intent>"` (add `--service <name>` to narrow results). If a service is missing, run `gxc cli index <service>`.
2. **Inspect parameters & body**: Run `gxc schema <service> <resource...> <method>` before calling any unfamiliar or mutating endpoint.
3. **Preview mutations**: For `POST`, `PUT`, `PATCH`, or `DELETE` requests, run with `--dry-run` first to verify the URL and JSON body.
4. **Minimize output tokens**: Pass `--fields` on list/get commands whenever you only need specific fields (e.g., `--fields "items(name,status)"`).
5. **Wait for LROs when needed**: Pass `--wait` on mutating endpoints that return a Google Cloud Operation.
6. **Open Console pages for UI-only steps**: For OAuth consent screen or OAuth client ID setup (no public REST API), run `gxc open oauth --project <id>` or `gxc open oauth-personal`.
7. **Pin API versions or use raw fallback**: Use `<service>@<version>` (e.g. `iam@v1`) for non-default API versions, or `gxc raw <METHOD> <URL>` for endpoints absent from Google Discovery.
8. **Parse stdout as JSON**: `gxc` writes JSON strictly to `stdout` and diagnostics/errors to `stderr`.
