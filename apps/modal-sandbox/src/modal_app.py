import os
import sys
import time
from pathlib import Path

import modal

_project_root = Path(__file__).resolve().parents[1]
if str(_project_root) not in sys.path:
    sys.path.insert(0, str(_project_root))

from src.main import app as fastapi_app
from src.orchestrator import drain_snapshot_queue_now, enqueue_snapshot_refresh

_src_dir = Path(__file__).resolve().parent
_base_image = os.getenv(
    "MODAL_SANDBOX_IMAGE", "docker.io/parkersm1th/magical-cloud:0.0.3"
)

image = (
    modal.Image.from_registry(_base_image, add_python="3.11")
    .run_commands(
        "set -eux; "
        "if ! command -v npm >/dev/null 2>&1; then "
        "  if command -v apt-get >/dev/null 2>&1; then "
        "    apt-get update && apt-get install -y nodejs npm && rm -rf /var/lib/apt/lists/*; "
        "  elif command -v apk >/dev/null 2>&1; then "
        "    apk add --no-cache nodejs npm; "
        "  else "
        "    echo 'No supported package manager found for installing npm' >&2; "
        "    exit 1; "
        "  fi; "
        "fi"
    )
    .run_commands(
        "set -eux; "
        "if ! command -v codex >/dev/null 2>&1; then npm install -g @openai/codex; fi; "
        "command -v codex"
    )
    .pip_install(
        "fastapi>=0.116.1",
        "uvicorn>=0.34.0",
        "websockets>=14.2",
    )
)
image = image.add_local_dir(_src_dir, "/root/src", copy=True)

modal_app = modal.App("magical-agent-sandbox")
secret_name = os.getenv("MODAL_SANDBOX_SECRET_NAME", "magical-sandbox-secrets")
runtime_secrets = [modal.Secret.from_name(secret_name)] if secret_name else []
npm_cache_volume = modal.Volume.from_name("magical-agent-npm-cache", create_if_missing=True)


@modal_app.function(
    image=image,
    timeout=60 * 60,
    startup_timeout=60 * 10,
    min_containers=1,
    max_containers=4,
    scaledown_window=60 * 15,
    secrets=runtime_secrets,
    volumes={"/cache/npm": npm_cache_volume},
    env={
        "RUNTIME_COORDINATION_MODE": os.getenv("RUNTIME_COORDINATION_MODE", "modal_native"),
        "NPM_CONFIG_CACHE": "/cache/npm",
        "NPM_CONFIG_PREFER_OFFLINE": "true",
        "NPM_CONFIG_AUDIT": "false",
        "NPM_CONFIG_FUND": "false",
        "NPM_CONFIG_UPDATE_NOTIFIER": "false",
    },
)
@modal.asgi_app()
def web_api():
    return fastapi_app


@modal_app.function(
    image=image,
    timeout=60 * 15,
    schedule=modal.Cron("*/30 * * * *"),
    secrets=runtime_secrets,
    volumes={"/cache/npm": npm_cache_volume},
    env={
        "RUNTIME_COORDINATION_MODE": os.getenv("RUNTIME_COORDINATION_MODE", "modal_native"),
        "NPM_CONFIG_CACHE": "/cache/npm",
        "NPM_CONFIG_PREFER_OFFLINE": "true",
        "NPM_CONFIG_AUDIT": "false",
        "NPM_CONFIG_FUND": "false",
        "NPM_CONFIG_UPDATE_NOTIFIER": "false",
    },
)
async def snapshot_refresh_cron() -> None:
    await enqueue_snapshot_refresh(
        {
            "job_id": f"cron-{int(time.time())}",
            "repo_id": os.getenv("DEFAULT_REPO_ID", "magical"),
            "branch": os.getenv("DEFAULT_REPO_BRANCH", "develop"),
            "source": "cron",
            "requested_by_user_id": None,
        }
    )
    # Process the queued job in the same scheduled invocation so cron refresh
    # does not depend on background task lifetime in short-lived containers.
    await drain_snapshot_queue_now()
