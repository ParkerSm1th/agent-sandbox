# Modal Sandbox

This service hosts Modal-native orchestration for per-session sandboxes and exposes:

- `POST /start`
- `POST /turn`
- `POST /interrupt`
- `GET /events?session_id=...&after_seq=...&limit=...`
- `POST /stop`
- `POST /orchestrator/session/ensure`
- `POST /orchestrator/turn/enqueue`
- `POST /orchestrator/turn/interrupt`
- `GET /orchestrator/events?session_id=...&after_seq=...&limit=...`
- `POST /orchestrator/snapshot/refresh`
- `GET /orchestrator/snapshot/latest`
- `GET /orchestrator/snapshot/jobs/{job_id}`

## Run locally

```bash
uv sync --project apps/modal-sandbox
uv run --project apps/modal-sandbox uvicorn src.main:app --reload
```

Recommended dev invocation:

```bash
SANDBOX_API_TOKEN=dev-token \
OPENAI_API_KEY=... \
GITHUB_TOKEN=... \
TURBO_TEAM=... \
TURBO_TOKEN=... \
DOPPLER_TOKEN=... \
uv run --project apps/modal-sandbox uvicorn src.main:app --host 127.0.0.1 --port 9000 --reload
```

## Required runtime dependencies

- Sandbox process must have Codex auth (`OPENAI_API_KEY` or logged-in session).
- Deploy image build ensures `codex` is present (installs via npm when missing).

Optional env vars:

- `SANDBOX_API_TOKEN`: bearer token checked on all endpoints.
- `CODEX_APP_SERVER_CMD`: override command (default: `codex app-server`).
- `CODEX_MODEL`: force model for new threads.
- `CODEX_SANDBOX_MODE`: `danger-full-access` (default), `workspace-write`, `read-only`.
- `CODEX_EPHEMERAL`: `true`/`false` for thread persistence.
- `SANDBOX_WORKSPACE_ROOT`: workspace root for per-session dirs (default `/tmp/magical-sessions`).
- `GITHUB_TOKEN`: optional token used to clone private repos on session start.
- `TURBO_TEAM`: required by post-clone setup script.
- `TURBO_TOKEN`: required by post-clone setup script.
- `DOPPLER_TOKEN`: required by post-clone setup script.
- `MODAL_SANDBOX_IMAGE`: base image for Modal runtime. Defaults to `docker.io/parkersm1th/magical-cloud:0.0.2`.
  - Must include `linux/amd64` in the published manifest. ARM-only tags will fail deploy on Modal.
- `RUNTIME_COORDINATION_MODE`: `legacy` or `modal_native` (default in this project should be `modal_native`).
- `CONTROL_PLANE_BASE_URL`: control-plane base URL used for snapshot status callbacks.
- `INTERNAL_API_TOKEN`: internal auth token shared with control-plane for snapshot callbacks.
- `SNAPSHOT_REPO_FULL_NAME`: repo for auto/manual snapshot refresh (default `getmagical/magical`).
- `SNAPSHOT_BRANCH`: branch for snapshot refresh (default `develop`).

## Deploy to Modal

1. Authenticate Modal:

```bash
uv run --project apps/modal-sandbox modal token new
```

2. Create runtime secret (this is what `modal_app.py` mounts by default):

```bash
uv run --project apps/modal-sandbox modal secret create magical-sandbox-secrets \
  OPENAI_API_KEY=... \
  GITHUB_TOKEN=... \
  TURBO_TEAM=magical-4b36cd6a \
  TURBO_TOKEN=... \
  DOPPLER_TOKEN=... \
  CONTROL_PLANE_BASE_URL=https://<your-control-plane-host> \
  INTERNAL_API_TOKEN=<same-internal-token-as-control-plane> \
  SANDBOX_API_TOKEN=change-me
```

3. Deploy:

```bash
uv run --project apps/modal-sandbox modal deploy src/modal_app.py
```

This deployment uses the Docker image `docker.io/parkersm1th/magical-cloud:0.0.2` by default.
You can override it at deploy time:

```bash
MODAL_SANDBOX_IMAGE=docker.io/parkersm1th/magical-cloud:0.0.2 \
uv run --project apps/modal-sandbox modal deploy src/modal_app.py
```

If you want a different secret name:

```bash
MODAL_SANDBOX_SECRET_NAME=my-secret-name \
uv run --project apps/modal-sandbox modal deploy src/modal_app.py
```

4. Copy the deployed web endpoint URL from Modal output and set it in control-plane:

```bash
SANDBOX_API_BASE_URL=https://<your-modal-endpoint>
SANDBOX_API_TOKEN=change-me
```

For local control-plane, put those in `apps/control-plane/.dev.vars`.

## Important behavior

- Modal-native mode uses:
  - `modal.Dict` for session registry + snapshot metadata
  - `modal.Queue` for turn jobs + snapshot jobs
  - scheduled `snapshot_refresh_cron` every 30 minutes
- Snapshot builds refresh `getmagical/magical@develop`, run setup commands, then create filesystem snapshots.
- Session ensure prefers latest snapshot for warm start; falls back to cold setup if no ready snapshot exists.
- Runtime events are exposed via `/orchestrator/events` for control-plane replay/streaming.
