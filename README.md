# Magical Cloud Agent (MVP Scaffold)

This repo contains the first-pass implementation for the Magical cloud-agent architecture:

- `apps/control-plane`: Cloudflare Worker + Durable Objects + D1 APIs
- `apps/web`: Next.js web UI with Google sign-in, realtime timeline, and tool activity stream
- `apps/modal-sandbox`: Modal-native orchestrator (`Sandbox` + `Queue` + `Dict`) with snapshot warm starts
- `packages/contracts`: Shared API/event schemas
- `infra/d1/migrations`: D1 schema migrations
- `infra/terraform`: Cloudflare Terraform scaffold

## Quick start

1. Install JS deps:

```bash
pnpm install
```

2. Build shared contracts and run tests:

```bash
pnpm --filter @magical/contracts build
pnpm test
```

3. Configure worker env vars (`wrangler secret put`):
- `APP_SESSION_SECRET`
- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `GOOGLE_REDIRECT_URI`
- `APP_BASE_URL`
- `ALLOWED_EMAIL_DOMAIN` (optional, defaults to `magical.com`)
- `SECRETS_MASTER_KEY` (base64url 256-bit key)
- `SANDBOX_API_BASE_URL` (optional Modal API URL)
- `SANDBOX_API_TOKEN` (optional bearer token for sandbox API)
- `RUNTIME_COORDINATION_MODE` (`legacy` or `modal_native`)
- `DEFAULT_REPO_ID` (optional, default `magical`)
- `DEFAULT_REPO_FULL_NAME` (optional, default `getmagical/magical`)
- `DEFAULT_REPO_BRANCH` (optional, default `develop`)

4. Apply D1 migrations:
   - `infra/d1/migrations/001_init.sql`
   - `infra/d1/migrations/002_session_titles.sql`
   - `infra/d1/migrations/003_snapshots.sql`

5. Run control-plane worker + web app:

```bash
pnpm --filter @magical/control-plane dev
pnpm --filter @magical/web dev
```

Web app config lives in `apps/web/.env.local`:

```bash
CONTROL_PLANE_BASE_URL=http://localhost:8787
NEXT_PUBLIC_CONTROL_PLANE_BASE_URL=http://localhost:8787
```

## Real Runtime Setup (Local)

By default, turns run in simulated mode inside the control-plane DO unless `SANDBOX_API_BASE_URL` is set.
Set `RUNTIME_COORDINATION_MODE=modal_native` to use the Modal-native queue/sandbox orchestration path.

1. Start the sandbox API:

```bash
uv sync --project apps/modal-sandbox
SANDBOX_API_TOKEN=dev-token \
uv run --project apps/modal-sandbox uvicorn src.main:app --host 127.0.0.1 --port 9000 --reload
```

2. Configure control-plane dev vars (`apps/control-plane/.dev.vars`):

```bash
SANDBOX_API_BASE_URL=http://127.0.0.1:9000
SANDBOX_API_TOKEN=dev-token
RUNTIME_COORDINATION_MODE=modal_native
```

3. Restart control-plane and web workers.

4. Verify runtime mode:

```bash
curl -s http://localhost:8787/api/v1/runtime
```

Expected: `"executionMode":"sandbox-api"`.

## Real Runtime Setup (Modal)

1. Deploy sandbox to Modal:

```bash
uv run --project apps/modal-sandbox modal token new
uv run --project apps/modal-sandbox modal secret create magical-sandbox-secrets \
  OPENAI_API_KEY=... \
  GITHUB_TOKEN=... \
  TURBO_TEAM=magical-4b36cd6a \
  TURBO_TOKEN=... \
  DOPPLER_TOKEN=... \
  CONTROL_PLANE_BASE_URL=https://<your-control-plane-host> \
  INTERNAL_API_TOKEN=<same-internal-token-as-control-plane> \
  SANDBOX_API_TOKEN=change-me
MODAL_SANDBOX_IMAGE=docker.io/parkersm1th/magical-cloud:0.0.3 \
uv run --project apps/modal-sandbox modal deploy apps/modal-sandbox/src/modal_app.py
```

2. Set control-plane sandbox config to your Modal endpoint:

For local `wrangler dev`:

```bash
# apps/control-plane/.dev.vars
SANDBOX_API_BASE_URL=https://<your-modal-endpoint>
SANDBOX_API_TOKEN=change-me
RUNTIME_COORDINATION_MODE=modal_native
```

For deployed Worker:

```bash
cd apps/control-plane
printf '%s' 'https://<your-modal-endpoint>' | npx wrangler secret put SANDBOX_API_BASE_URL
printf '%s' 'change-me' | npx wrangler secret put SANDBOX_API_TOKEN
```

3. Restart control-plane and verify:

```bash
curl -s http://localhost:8787/api/v1/runtime
```

Expected: `"executionMode":"sandbox-api"`.

## Notes

- Sandbox requires `codex` availability in runtime (`codex exec` path for modal-native orchestration).
- If Codex is not logged in, set `OPENAI_API_KEY` in the sandbox process environment.
- Repo bootstrap defaults to `getmagical/magical` and is auto-provisioned in D1.
- Modal-native mode uses per-session sandboxes and queue-based turn dispatch.
- Snapshot refresh runs every 30 minutes and can be triggered manually from `/settings`.
- Snapshot status APIs:
  - `GET /api/v1/runtime/snapshots`
  - `POST /api/v1/runtime/snapshots/refresh`
  - `GET /api/v1/runtime/snapshots/jobs/:jobId`
- Modal sandbox base image defaults to `docker.io/parkersm1th/magical-cloud:0.0.3`.
  - That image tag must include `linux/amd64` support (or multi-arch). ARM-only tags fail Modal deploy.
- For private GitHub repos, set `GITHUB_TOKEN` in the Modal runtime secret. Recommended token:
  - Fine-grained PAT scoped only to `getmagical/magical`
  - Repository permission: `Contents: Read-only`
  - If your org uses SSO, authorize the token for the org.
