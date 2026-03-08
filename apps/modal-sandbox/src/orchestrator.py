import asyncio
import contextlib
import inspect
import json
import os
import shlex
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from functools import lru_cache
from typing import Any, TypeVar

import modal

from .types import RuntimeEvent

DEFAULT_BASE_IMAGE = "docker.io/parkersm1th/magical-cloud:0.0.3"
DEFAULT_REPO_FULL_NAME = "getmagical/magical"
DEFAULT_REPO_ID = "magical"
DEFAULT_BRANCH = "develop"
DEFAULT_WORKDIR = "/workspace/magical"
DEFAULT_ROOT_WORKDIR = "/"
DEFAULT_DATABASE_URL = "postgresql://magical-dev@localhost/magical_agt"
DEFAULT_POSTGRES_PORT = "5432"
DEFAULT_POSTGRES_DATA_DIR = "/tmp/magical-pgdata"
MAX_EVENTS_PER_SESSION = 6000
MAX_SNAPSHOT_LOG_ENTRIES = 200
T = TypeVar("T")

SESSION_REGISTRY = modal.Dict.from_name("magical-session-registry", create_if_missing=True)
SESSION_EVENTS = modal.Dict.from_name("magical-session-events", create_if_missing=True)
TURN_QUEUE = modal.Queue.from_name("magical-turn-queue", create_if_missing=True)
SNAPSHOT_QUEUE = modal.Queue.from_name("magical-snapshot-queue", create_if_missing=True)
ORCHESTRATOR_STATE = modal.Dict.from_name("magical-orchestrator-state", create_if_missing=True)
NPM_CACHE_VOLUME = modal.Volume.from_name("magical-agent-npm-cache", create_if_missing=True)

_turn_worker_task: asyncio.Task[None] | None = None
_snapshot_worker_task: asyncio.Task[None] | None = None
_turn_worker_guard = asyncio.Lock()
_snapshot_worker_guard = asyncio.Lock()

SNAPSHOT_LATEST_KEY = "snapshot:magical:develop:latest"
SNAPSHOT_LOCK_KEY = "snapshot:magical:develop:lock"
SNAPSHOT_JOBS_KEY_PREFIX = "snapshot-job:"
SNAPSHOT_LAST_ATTEMPT_KEY = "snapshot:magical:develop:last-attempt"


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def session_git_branch_name(session_id: str) -> str:
    stem = "".join(ch for ch in session_id.lower() if ch.isalnum())
    if not stem:
        stem = "session"
    return f"ps/{stem[:8]}"


async def maybe_await(value: T) -> T:
    if inspect.isawaitable(value):
        return await value
    return value


def snapshot_stdout(job_id: str, message: str) -> None:
    print(f"[snapshot:{job_id}] {message}", flush=True)


async def append_snapshot_job_log(job_id: str, message: str) -> None:
    key = f"{SNAPSHOT_JOBS_KEY_PREFIX}{job_id}"
    existing = await maybe_await(ORCHESTRATOR_STATE.get(key))
    if not isinstance(existing, dict):
        return
    logs = list(existing.get("logs", [])) if isinstance(existing.get("logs"), list) else []
    logs.append({"ts": now_iso(), "message": message})
    if len(logs) > MAX_SNAPSHOT_LOG_ENTRIES:
        logs = logs[-MAX_SNAPSHOT_LOG_ENTRIES:]
    existing["logs"] = logs
    await maybe_await(ORCHESTRATOR_STATE.put(key, existing))


async def snapshot_log(job_id: str, message: str) -> None:
    snapshot_stdout(job_id, message)
    await append_snapshot_job_log(job_id, message)


async def update_snapshot_job_state(job_id: str, **fields: Any) -> None:
    key = f"{SNAPSHOT_JOBS_KEY_PREFIX}{job_id}"
    existing = await maybe_await(ORCHESTRATOR_STATE.get(key))
    state = existing if isinstance(existing, dict) else {"job_id": job_id}
    state.update(fields)
    await maybe_await(ORCHESTRATOR_STATE.put(key, state))


def runtime_env() -> dict[str, str]:
    return {
        "NPM_CONFIG_CACHE": "/cache/npm",
        "NPM_CONFIG_PREFER_OFFLINE": "true",
        "NPM_CONFIG_AUDIT": "false",
        "NPM_CONFIG_FUND": "false",
        "NPM_CONFIG_UPDATE_NOTIFIER": "false",
        "DATABASE_URL": os.getenv("SANDBOX_DATABASE_URL", DEFAULT_DATABASE_URL),
        "PGPORT": os.getenv("SANDBOX_POSTGRES_PORT", DEFAULT_POSTGRES_PORT),
        "PGDATA": os.getenv("SANDBOX_POSTGRES_DATA_DIR", DEFAULT_POSTGRES_DATA_DIR),
        "PGHOST": "127.0.0.1",
    }


def runtime_secrets() -> list[modal.Secret]:
    secret_name = os.getenv("MODAL_SANDBOX_SECRET_NAME", "magical-sandbox-secrets")
    if not secret_name:
        return []
    return [modal.Secret.from_name(secret_name)]


def snapshot_filesystem_timeout_seconds() -> int:
    raw = os.getenv("SNAPSHOT_FILESYSTEM_TIMEOUT_SECONDS", "").strip()
    if not raw:
        return 10 * 60
    try:
        value = int(raw)
    except ValueError:
        return 10 * 60
    return max(60, value)


def build_postgres_bootstrap_command() -> str:
    return "\n".join(
        [
            "set -euo pipefail",
            "PGDATA=\"${PGDATA:-/tmp/magical-pgdata}\"",
            "PGPORT=\"${PGPORT:-5432}\"",
            "PGLOG=\"${PGLOG:-/tmp/magical-postgres.log}\"",
            "TARGET_ROLE=\"magical-dev\"",
            "TARGET_DB=\"magical_agt\"",
            "",
            "if ! command -v psql >/dev/null 2>&1 || ! command -v pg_ctl >/dev/null 2>&1 || ! command -v initdb >/dev/null 2>&1; then",
            "  if command -v apt-get >/dev/null 2>&1; then",
            "    export DEBIAN_FRONTEND=noninteractive",
            "    apt-get update && apt-get install -y postgresql postgresql-client && rm -rf /var/lib/apt/lists/*",
            "  elif command -v apk >/dev/null 2>&1; then",
            "    apk add --no-cache postgresql postgresql-client",
            "  elif command -v yum >/dev/null 2>&1; then",
            "    yum install -y postgresql-server postgresql",
            "  else",
            "    echo 'unable to install postgres: no supported package manager' >&2",
            "    exit 1",
            "  fi",
            "fi",
            "",
            "if ! command -v initdb >/dev/null 2>&1 || ! command -v pg_ctl >/dev/null 2>&1 || ! command -v psql >/dev/null 2>&1; then",
            "  PG_BIN_PATH=$(find /usr/lib/postgresql -maxdepth 3 -type f -name initdb 2>/dev/null | head -n 1 || true)",
            "  if [ -n \"$PG_BIN_PATH\" ]; then",
            "    export PATH=\"$(dirname \"$PG_BIN_PATH\"):$PATH\"",
            "  fi",
            "fi",
            "",
            "if ! command -v initdb >/dev/null 2>&1 || ! command -v pg_ctl >/dev/null 2>&1 || ! command -v psql >/dev/null 2>&1; then",
            "  echo 'postgres binaries not available after install' >&2",
            "  exit 1",
            "fi",
            "",
            "if id -u postgres >/dev/null 2>&1; then",
            "  PG_OS_USER=postgres",
            "else",
            "  PG_OS_USER=$(id -un)",
            "fi",
            "",
            "run_pg() {",
            "  if [ \"$(id -un)\" = \"$PG_OS_USER\" ]; then",
            "    bash -lc \"$1\"",
            "  else",
            "    su -s /bin/bash -c \"$1\" \"$PG_OS_USER\"",
            "  fi",
            "}",
            "",
            "pg_ready() {",
            "  pg_isready -h 127.0.0.1 -p \"$PGPORT\" >/dev/null 2>&1",
            "}",
            "",
            "mkdir -p \"$PGDATA\"",
            "touch \"$PGLOG\"",
            "if [ \"$(id -u)\" -eq 0 ]; then",
            "  chown -R \"$PG_OS_USER\":\"$PG_OS_USER\" \"$PGDATA\" || true",
            "  chown \"$PG_OS_USER\":\"$PG_OS_USER\" \"$PGLOG\" || true",
            "fi",
            "",
            "if ! run_pg \"[ -f \\\"$PGDATA/PG_VERSION\\\" ]\"; then",
            "  run_pg \"initdb -D \\\"$PGDATA\\\" >/dev/null\"",
            "fi",
            "run_pg \"grep -q \\\"^listen_addresses *= *'127.0.0.1'\\\" \\\"$PGDATA/postgresql.conf\\\" || printf \\\"listen_addresses='127.0.0.1'\\\\n\\\" >> \\\"$PGDATA/postgresql.conf\\\"\"",
            "run_pg \"grep -q \\\"^port *= *$PGPORT\\\" \\\"$PGDATA/postgresql.conf\\\" || printf \\\"port=%s\\\\n\\\" \\\"$PGPORT\\\" >> \\\"$PGDATA/postgresql.conf\\\"\"",
            "run_pg \"grep -q \\\"^host all all 127.0.0.1/32 trust$\\\" \\\"$PGDATA/pg_hba.conf\\\" || printf \\\"host all all 127.0.0.1/32 trust\\\\n\\\" >> \\\"$PGDATA/pg_hba.conf\\\"\"",
            "run_pg \"grep -q \\\"^host all all ::1/128 trust$\\\" \\\"$PGDATA/pg_hba.conf\\\" || printf \\\"host all all ::1/128 trust\\\\n\\\" >> \\\"$PGDATA/pg_hba.conf\\\"\"",
            "",
            "if pg_ready; then",
            "  echo \"postgres already listening on 127.0.0.1:$PGPORT\"",
            "else",
            "  if run_pg \"pg_ctl -D \\\"$PGDATA\\\" status >/dev/null 2>&1\"; then",
            "    echo \"postgres cluster already running for $PGDATA; restarting with expected host/port\"",
            "    run_pg \"pg_ctl -D \\\"$PGDATA\\\" -m fast stop >/dev/null 2>&1 || true\"",
            "  fi",
            "",
            "  if run_pg \"[ -f \\\"$PGDATA/postmaster.pid\\\" ]\"; then",
            "    STALE_PID=$(run_pg \"head -n 1 \\\"$PGDATA/postmaster.pid\\\" 2>/dev/null || true\")",
            "    if [ -n \"${STALE_PID:-}\" ] && ! kill -0 \"$STALE_PID\" >/dev/null 2>&1; then",
            "      run_pg \"rm -f \\\"$PGDATA/postmaster.pid\\\"\"",
            "      echo \"removed stale postmaster.pid ($STALE_PID)\"",
            "    fi",
            "  fi",
            "",
            "  rm -f \"/tmp/.s.PGSQL.${PGPORT}\" \"/tmp/.s.PGSQL.${PGPORT}.lock\" >/dev/null 2>&1 || true",
            "",
            "  if ! run_pg \"pg_ctl -D \\\"$PGDATA\\\" -l \\\"$PGLOG\\\" -o \\\"-h 127.0.0.1 -p $PGPORT -k /tmp\\\" -w start\"; then",
            "    if ! pg_ready; then",
            "      echo \"failed to start postgres on 127.0.0.1:$PGPORT\" >&2",
            "      tail -n 120 \"$PGLOG\" || true",
            "      ls -la /tmp/.s.PGSQL* 2>/dev/null || true",
            "      run_pg \"ls -la \\\"$PGDATA\\\"\" || true",
            "      exit 1",
            "    fi",
            "  fi",
            "fi",
            "",
            "ready=0",
            "for _ in 1 2 3 4 5 6 7 8 9 10; do",
            "  if pg_ready; then",
            "    ready=1",
            "    break",
            "  fi",
            "  sleep 1",
            "done",
            "if [ \"$ready\" -ne 1 ]; then",
            "  echo 'postgres did not become ready in time' >&2",
            "  tail -n 120 \"$PGLOG\" || true",
            "  exit 1",
            "fi",
            "",
            "run_pg \"psql -h 127.0.0.1 -p \\\"$PGPORT\\\" -v ON_ERROR_STOP=1 -d postgres -c \\\"DO \\\\\\$\\\\\\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '$TARGET_ROLE') THEN CREATE ROLE \\\\\\\"$TARGET_ROLE\\\\\\\" LOGIN CREATEDB; END IF; END \\\\\\$\\\\\\$;\\\"\"",
            "run_pg \"psql -h 127.0.0.1 -p \\\"$PGPORT\\\" -tAc \\\"SELECT 1 FROM pg_database WHERE datname='$TARGET_DB'\\\" | grep -q 1 || psql -h 127.0.0.1 -p \\\"$PGPORT\\\" -v ON_ERROR_STOP=1 -d postgres -c \\\"CREATE DATABASE \\\\\\\"$TARGET_DB\\\\\\\" OWNER \\\\\\\"$TARGET_ROLE\\\\\\\";\\\"\"",
            "psql \"postgresql://$TARGET_ROLE@localhost/$TARGET_DB\" -v ON_ERROR_STOP=1 -c 'SELECT 1;' >/dev/null",
            "echo \"postgres ready at postgresql://$TARGET_ROLE@localhost/$TARGET_DB\"",
        ]
    )


@lru_cache(maxsize=1)
def runtime_image() -> modal.Image:
    base_image = os.getenv("MODAL_SANDBOX_IMAGE", DEFAULT_BASE_IMAGE)
    return (
        modal.Image.from_registry(base_image, add_python="3.11")
        .run_commands(
            "set -eux; "
            "if ! command -v npm >/dev/null 2>&1; then "
            "  if command -v apt-get >/dev/null 2>&1; then "
            "    apt-get update && apt-get install -y nodejs npm && rm -rf /var/lib/apt/lists/*; "
            "  elif command -v apk >/dev/null 2>&1; then "
            "    apk add --no-cache nodejs npm; "
            "  else "
            "    echo 'No supported package manager found for installing npm' >&2; exit 1; "
            "  fi; "
            "fi"
        )
        .run_commands(
            "set -eux; "
            "if ! command -v rg >/dev/null 2>&1; then "
            "  if command -v apt-get >/dev/null 2>&1; then "
            "    apt-get update && apt-get install -y ripgrep && rm -rf /var/lib/apt/lists/*; "
            "  elif command -v apk >/dev/null 2>&1; then "
            "    apk add --no-cache ripgrep; "
            "  elif command -v yum >/dev/null 2>&1; then "
            "    yum install -y ripgrep; "
            "  else "
            "    echo 'No supported package manager found for installing ripgrep' >&2; exit 1; "
            "  fi; "
            "fi; "
            "rg --version | head -n 1"
        )
        .run_commands(
            "set -eux; "
            "if ! command -v codex >/dev/null 2>&1; then npm install -g @openai/codex; fi; "
            "command -v codex"
        )
    )


def session_registry_key(session_id: str) -> str:
    return f"session:{session_id}"


def session_events_key(session_id: str) -> str:
    return f"events:{session_id}"


async def get_session_registry(session_id: str) -> dict[str, Any] | None:
    raw = await maybe_await(SESSION_REGISTRY.get(session_registry_key(session_id)))
    if isinstance(raw, dict):
        return raw
    return None


async def put_session_registry(session_id: str, state: dict[str, Any]) -> None:
    await maybe_await(SESSION_REGISTRY.put(session_registry_key(session_id), state))


async def clear_session_registry(session_id: str) -> None:
    await maybe_await(SESSION_REGISTRY.pop(session_registry_key(session_id), None))


async def get_session_events_state(session_id: str) -> dict[str, Any]:
    raw = await maybe_await(SESSION_EVENTS.get(session_events_key(session_id)))
    if isinstance(raw, dict) and isinstance(raw.get("events"), list):
        return raw
    return {"next_seq": 1, "events": []}


async def append_session_event(
    session_id: str,
    event_type: str,
    data: dict[str, Any],
    *,
    turn_id: str | None = None,
) -> RuntimeEvent:
    state = await get_session_events_state(session_id)
    seq = int(state.get("next_seq", 1))
    envelope = RuntimeEvent(
        seq=seq,
        ts=now_iso(),
        turn_id=turn_id,
        type=event_type,
        data=data,
    )
    events = list(state.get("events", []))
    events.append(envelope.model_dump())
    if len(events) > MAX_EVENTS_PER_SESSION:
        events = events[-MAX_EVENTS_PER_SESSION:]
    state["events"] = events
    state["next_seq"] = seq + 1
    await maybe_await(SESSION_EVENTS.put(session_events_key(session_id), state))
    return envelope


async def get_session_events(session_id: str, after_seq: int, limit: int) -> list[RuntimeEvent]:
    state = await get_session_events_state(session_id)
    rows = state.get("events", [])
    output: list[RuntimeEvent] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        seq = int(row.get("seq", 0))
        if seq <= after_seq:
            continue
        output.append(RuntimeEvent(**row))
        if len(output) >= limit:
            break
    return output


async def read_stream(stream: Any) -> str:
    if stream is None:
        return ""
    reader = getattr(stream, "read", None)
    if not callable(reader):
        return ""
    value = reader()
    value = await maybe_await(value)
    if value is None:
        return ""
    if isinstance(value, bytes):
        return value.decode(errors="replace")
    return str(value)


def decode_stream_chunk(chunk: Any) -> str:
    if chunk is None:
        return ""
    if isinstance(chunk, bytes):
        return chunk.decode(errors="replace")
    return str(chunk)


async def stream_text_lines(stream: Any, on_line: Any) -> None:
    if stream is None:
        return

    readline = getattr(stream, "readline", None)
    if callable(readline):
        while True:
            chunk = readline()
            chunk = await maybe_await(chunk)
            if not chunk:
                break
            text = decode_stream_chunk(chunk)
            if not text:
                continue
            await on_line(text)
        return

    text = await read_stream(stream)
    if not text:
        return
    for line in text.splitlines(keepends=True):
        await on_line(line)


def normalize_codex_item_type(item_type: str) -> str:
    mapping = {
        "command_execution": "commandExecution",
        "file_change": "fileChange",
        "agent_message": "agentMessage",
        "mcp_tool_call": "mcpToolCall",
        "web_search": "webSearch",
        "plan_update": "plan",
    }
    return mapping.get(item_type, item_type)


def codex_item_title(item_type: str) -> str:
    if item_type == "reasoning":
        return "Reasoning"
    if item_type == "commandExecution":
        return "Command"
    if item_type == "fileChange":
        return "Edited files"
    if item_type == "mcpToolCall":
        return "Tool call"
    if item_type == "webSearch":
        return "Web search"
    if item_type == "plan":
        return "Updated plan"
    if item_type == "agentMessage":
        return "Assistant Message"
    return item_type


def as_text(value: Any) -> str | None:
    if isinstance(value, str) and value:
        return value
    if isinstance(value, list):
        parts = [str(part) for part in value if part is not None]
        if parts:
            return " ".join(parts)
    return None


def collect_file_change_paths(item: dict[str, Any]) -> list[str]:
    paths: list[str] = []
    seen: set[str] = set()

    def add_path(candidate: Any) -> None:
        if not isinstance(candidate, str):
            return
        value = candidate.strip()
        if not value:
            return
        if value.startswith("./"):
            value = value[2:]
        if value in seen:
            return
        seen.add(value)
        paths.append(value)

    for key in ("file_path", "filePath", "path", "relative_path", "relativePath", "file_name", "fileName"):
        add_path(item.get(key))

    changes = item.get("changes")
    if isinstance(changes, list):
        for change in changes:
            if not isinstance(change, dict):
                continue
            for key in ("path", "file_path", "filePath", "relative_path", "relativePath", "file_name", "fileName"):
                add_path(change.get(key))

    files = item.get("files")
    if isinstance(files, list):
        for file_entry in files:
            if isinstance(file_entry, str):
                add_path(file_entry)
                continue
            if not isinstance(file_entry, dict):
                continue
            for key in ("path", "file_path", "filePath", "relative_path", "relativePath", "file_name", "fileName"):
                add_path(file_entry.get(key))

    return paths


def extract_file_change_fields(item: dict[str, Any]) -> tuple[str | None, int | None, str | None]:
    paths = collect_file_change_paths(item)
    file_path: str | None = paths[0] if paths else None
    change_count: int | None = None
    diff_text: str | None = None

    changes = item.get("changes")
    if isinstance(changes, list):
        change_count = len(changes)

    files = item.get("files")
    if isinstance(files, list):
        if change_count is None:
            change_count = len(files)

    for key in ("diff", "patch", "aggregated_output", "output", "stdout"):
        value = item.get(key)
        if isinstance(value, str) and value:
            diff_text = value
            break

    return file_path, change_count, diff_text


async def fetch_git_diff_text(
    sandbox: modal.Sandbox,
    *,
    workdir: str,
    paths: list[str] | None = None,
) -> str:
    def _normalize_path(raw: str) -> str:
        value = raw.strip().replace("\\", "/")
        if not value:
            return ""
        if value.startswith("/workspace/magical/"):
            value = value[len("/workspace/magical/") :]
        elif value.startswith("/"):
            value = value[1:]
        if value.startswith("a/") or value.startswith("b/"):
            value = value[2:]
        return value

    async def _exec(command: str) -> tuple[int, str, str]:
        proc = await maybe_await(sandbox.exec("bash", "-lc", command, workdir=workdir))
        stdout_text, stderr_text = await asyncio.gather(
            read_stream(getattr(proc, "stdout", None)),
            read_stream(getattr(proc, "stderr", None)),
        )
        exit_code = int(await maybe_await(proc.wait()))
        return exit_code, stdout_text, stderr_text

    path_args = [_normalize_path(path) for path in (paths or []) if _normalize_path(path)]

    command = "git --no-pager diff --no-color"
    if path_args:
        command += " -- " + " ".join(shlex.quote(path) for path in path_args)

    _, stdout_text, stderr_text = await _exec(command)
    if stdout_text.strip():
        return stdout_text

    # `git diff` omits untracked files; synthesize unified diffs for net-new files.
    untracked_diffs: list[str] = []
    if path_args:
        for path in path_args:
            check_cmd = f"git ls-files --others --exclude-standard -- {shlex.quote(path)}"
            _, untracked_out, _ = await _exec(check_cmd)
            if not untracked_out.strip():
                continue
            # `--no-index` returns exit code 1 when a diff exists; that's expected here.
            diff_cmd = f"git --no-pager diff --no-color --no-index -- /dev/null {shlex.quote(path)}"
            _, new_file_diff, _ = await _exec(diff_cmd)
            if new_file_diff.strip():
                untracked_diffs.append(new_file_diff)
    else:
        # Global fallback path: include all untracked files (bounded to avoid excessive payload).
        _, all_untracked_out, _ = await _exec("git ls-files --others --exclude-standard")
        untracked_paths = [line.strip() for line in all_untracked_out.splitlines() if line.strip()][:30]
        for path in untracked_paths:
            diff_cmd = f"git --no-pager diff --no-color --no-index -- /dev/null {shlex.quote(path)}"
            _, new_file_diff, _ = await _exec(diff_cmd)
            if new_file_diff.strip():
                untracked_diffs.append(new_file_diff)

    if untracked_diffs:
        return "\n".join(untracked_diffs)

    return stderr_text if stderr_text.strip() else ""


async def run_command_with_events(
    session_id: str,
    sandbox: modal.Sandbox,
    *,
    title: str,
    command: str,
    workdir: str,
    turn_id: str | None = None,
    lifecycle: str = "startup",
) -> tuple[int, str, str]:
    item_id = f"cmd-{int(time.time() * 1000)}-{os.urandom(4).hex()}"
    await append_session_event(
        session_id,
        "turn.item.started",
        {
            "itemType": "commandExecution",
            "itemId": item_id,
            "title": title,
            "command": command,
            "cwd": workdir,
            "status": "running",
            "lifecycle": lifecycle,
        },
        turn_id=turn_id,
    )

    started = time.monotonic()
    process = await maybe_await(sandbox.exec("bash", "-lc", command, workdir=workdir))
    stdout_chunks: list[str] = []
    stderr_chunks: list[str] = []

    async def on_stdout_line(text: str) -> None:
        stdout_chunks.append(text)
        await append_session_event(
            session_id,
            "turn.command.delta",
            {"itemId": item_id, "text": text, "stream": "stdout", "lifecycle": lifecycle},
            turn_id=turn_id,
        )

    async def on_stderr_line(text: str) -> None:
        stderr_chunks.append(text)
        await append_session_event(
            session_id,
            "turn.command.delta",
            {"itemId": item_id, "text": text, "stream": "stderr", "lifecycle": lifecycle},
            turn_id=turn_id,
        )

    await asyncio.gather(
        stream_text_lines(getattr(process, "stdout", None), on_stdout_line),
        stream_text_lines(getattr(process, "stderr", None), on_stderr_line),
    )
    exit_code = int(await maybe_await(process.wait()))
    stdout_text = "".join(stdout_chunks)
    stderr_text = "".join(stderr_chunks)

    await append_session_event(
        session_id,
        "turn.item.completed",
        {
            "itemType": "commandExecution",
            "itemId": item_id,
            "title": title,
            "command": command,
            "cwd": workdir,
            "status": "completed" if exit_code == 0 else "failed",
            "exitCode": exit_code,
            "durationMs": int((time.monotonic() - started) * 1000),
            "lifecycle": lifecycle,
        },
        turn_id=turn_id,
    )

    return exit_code, stdout_text, stderr_text


async def create_session_sandbox(
    *,
    session_id: str,
    repo_id: str,
    branch: str,
    github_full_name: str,
    actor_user_id: str,
) -> dict[str, Any]:
    snapshot_meta = await maybe_await(ORCHESTRATOR_STATE.get(SNAPSHOT_LATEST_KEY))
    workdir = DEFAULT_WORKDIR
    session_git_branch = session_git_branch_name(session_id)
    used_snapshot_id: str | None = None
    sandbox: modal.Sandbox | None = None

    try:
        if isinstance(snapshot_meta, dict) and isinstance(snapshot_meta.get("modal_snapshot_id"), str):
            used_snapshot_id = snapshot_meta["modal_snapshot_id"]
            image = modal.Image.from_id(used_snapshot_id)
            sandbox = await maybe_await(
                modal.Sandbox.create(
                    "bash",
                    "-lc",
                    "while true; do sleep 300; done",
                    image=image,
                    timeout=60 * 60 * 8,
                    idle_timeout=60 * 30,
                    volumes={"/cache/npm": NPM_CACHE_VOLUME},
                    env=runtime_env(),
                    secrets=runtime_secrets(),
                    _experimental_enable_snapshot=True,
                )
            )
            await append_session_event(
                session_id,
                "turn.item.completed",
                {
                    "itemType": "commandExecution",
                    "itemId": f"warm-{int(time.time())}",
                    "title": "Snapshot warm start",
                    "command": "Restore from latest filesystem snapshot",
                    "cwd": workdir,
                    "status": "completed",
                    "exitCode": 0,
                    "durationMs": 0,
                    "lifecycle": "startup",
                },
            )
        else:
            sandbox = await maybe_await(
                modal.Sandbox.create(
                    "bash",
                    "-lc",
                    "while true; do sleep 300; done",
                    image=runtime_image(),
                    timeout=60 * 60 * 8,
                    idle_timeout=60 * 30,
                    volumes={"/cache/npm": NPM_CACHE_VOLUME},
                    env=runtime_env(),
                    secrets=runtime_secrets(),
                    _experimental_enable_snapshot=True,
                )
            )

            setup_commands: list[tuple[str, str, str]] = [
                (
                    "Clone repository",
                    "\n".join(
                        [
                            "set -euo pipefail",
                            f"mkdir -p {shlex.quote(workdir)}",
                            f"if [ ! -d {shlex.quote(workdir)}/.git ]; then",
                            "  clone_ok=0",
                            "  for attempt in 1 2 3; do",
                            "    if [ -n \"${GITHUB_TOKEN:-}\" ]; then",
                            "      AUTH=$(printf 'x-access-token:%s' \"$GITHUB_TOKEN\" | base64 | tr -d '\\n')",
                            f"      if git -c http.version=HTTP/1.1 -c http.https://github.com/.extraheader=\"Authorization: Basic $AUTH\" clone --depth 1 --branch {shlex.quote(branch)} https://github.com/{shlex.quote(github_full_name)}.git {shlex.quote(workdir)}; then clone_ok=1; break; fi",
                            "    else",
                            f"      if git -c http.version=HTTP/1.1 clone --depth 1 --branch {shlex.quote(branch)} https://github.com/{shlex.quote(github_full_name)}.git {shlex.quote(workdir)}; then clone_ok=1; break; fi",
                            "    fi",
                            f"    rm -rf {shlex.quote(workdir)}",
                            "    echo \"clone attempt ${attempt} failed, retrying...\" >&2",
                            "    sleep $((attempt * 2))",
                            "  done",
                            "  if [ \"$clone_ok\" -ne 1 ]; then echo \"clone failed after retries\" >&2; exit 1; fi",
                            "fi",
                        ]
                    ),
                    DEFAULT_ROOT_WORKDIR,
                ),
                (
                    "Validate setup env",
                    "set -euo pipefail\nfor key in TURBO_TEAM TURBO_TOKEN DOPPLER_TOKEN; do if [ -z \"${!key:-}\" ]; then echo \"missing required env: $key\" >&2; exit 1; fi; done",
                    workdir,
                ),
                ("Doppler setup", "set -euo pipefail\ndoppler setup --project=magical-agt --config=dev --no-interactive", workdir),
                ("Select Node version", "set -euo pipefail\nif command -v nvm >/dev/null 2>&1; then nvm use; fi", workdir),
                ("Install dependencies (npm ci)", "set -euo pipefail\nnpm ci --no-audit --no-fund --prefer-offline --cache /cache/npm", workdir),
                (
                    "Install Biome",
                    "set -euo pipefail\nBIOME_VERSION=$(node -p \"require('./package.json').devDependencies['@biomejs/biome'].replace('^', '')\")\nnpm install --no-save --prefer-offline --cache /cache/npm \"@biomejs/biome@${BIOME_VERSION}\"",
                    workdir,
                ),
                ("Run bootstrap-agent-links", "set -euo pipefail\nnpm run bootstrap-agent-links", workdir),
                ("Run setup-agents", "set -euo pipefail\nnpm run setup-agents", workdir),
                ("Run sync-agents", "set -euo pipefail\nnpm run sync-agents", workdir),
            ]
            for title, cmd, cmd_workdir in setup_commands:
                code, _, err = await run_command_with_events(
                    session_id,
                    sandbox,
                    title=title,
                    command=cmd,
                    workdir=cmd_workdir,
                    lifecycle="startup",
                )
                if code != 0:
                    raise RuntimeError(f"{title} failed: {err.strip() or 'unknown error'}")

        # Validate auth availability in both warm and cold starts so failures
        # are explicit before running any user turn.
        code, _, err = await run_command_with_events(
            session_id,
            sandbox,
            title="Validate OpenAI auth",
            command='set -euo pipefail\nif [ -z "${OPENAI_API_KEY:-}" ]; then echo "missing required env: OPENAI_API_KEY" >&2; exit 1; fi',
            workdir=workdir,
            lifecycle="startup",
        )
        if code != 0:
            raise RuntimeError(f"Validate OpenAI auth failed: {err.strip() or 'unknown error'}")

        code, _, err = await run_command_with_events(
            session_id,
            sandbox,
            title="Authenticate Codex CLI",
            command=(
                "set -euo pipefail\n"
                "printenv OPENAI_API_KEY | codex login --with-api-key >/tmp/codex-login.log 2>&1 "
                "|| (cat /tmp/codex-login.log >&2; exit 1)\n"
                "tail -n 1 /tmp/codex-login.log || true"
            ),
            workdir=workdir,
            lifecycle="startup",
        )
        if code != 0:
            raise RuntimeError(f"Authenticate Codex CLI failed: {err.strip() or 'unknown error'}")

        code, _, err = await run_command_with_events(
            session_id,
            sandbox,
            title="Ensure ripgrep",
            command="\n".join(
                [
                    "set -euo pipefail",
                    "if ! command -v rg >/dev/null 2>&1; then",
                    "  if command -v apt-get >/dev/null 2>&1; then",
                    "    apt-get update && apt-get install -y ripgrep && rm -rf /var/lib/apt/lists/*",
                    "  elif command -v apk >/dev/null 2>&1; then",
                    "    apk add --no-cache ripgrep",
                    "  elif command -v yum >/dev/null 2>&1; then",
                    "    yum install -y ripgrep",
                    "  else",
                    "    echo 'unable to install ripgrep: no supported package manager' >&2",
                    "    exit 1",
                    "  fi",
                    "fi",
                    "rg --version | head -n 1",
                ]
            ),
            workdir=workdir,
            lifecycle="startup",
        )
        if code != 0:
            raise RuntimeError(f"Ensure ripgrep failed: {err.strip() or 'unknown error'}")

        code, _, err = await run_command_with_events(
            session_id,
            sandbox,
            title="Start local PostgreSQL",
            command=build_postgres_bootstrap_command(),
            workdir=DEFAULT_ROOT_WORKDIR,
            lifecycle="startup",
        )
        if code != 0:
            raise RuntimeError(f"Start local PostgreSQL failed: {err.strip() or 'unknown error'}")

        code, _, err = await run_command_with_events(
            session_id,
            sandbox,
            title="Create session git branch",
            command="\n".join(
                [
                    "set -euo pipefail",
                    f"git fetch --depth=1 origin {shlex.quote(branch)} || true",
                    f"if git rev-parse --verify --quiet origin/{shlex.quote(branch)} >/dev/null; then",
                    f"  git checkout -B {shlex.quote(session_git_branch)} origin/{shlex.quote(branch)}",
                    "else",
                    f"  git checkout -B {shlex.quote(session_git_branch)}",
                    "fi",
                    "git branch --show-current",
                ]
            ),
            workdir=workdir,
            lifecycle="startup",
        )
        if code != 0:
            raise RuntimeError(f"Create session git branch failed: {err.strip() or 'unknown error'}")

        state = {
            "session_id": session_id,
            "repo_id": repo_id,
            "branch": branch,
            "session_git_branch": session_git_branch,
            "github_full_name": github_full_name,
            "sandbox_id": sandbox.object_id,
            "status": "ready",
            "snapshot_id": used_snapshot_id,
            "workdir": workdir,
            "updated_at": now_iso(),
            "last_actor_user_id": actor_user_id,
            "codex_thread_id": None,
        }
        await put_session_registry(session_id, state)
        return state
    except Exception:
        if sandbox is not None:
            with contextlib.suppress(Exception):
                await maybe_await(sandbox.terminate())
        raise


async def ensure_session(
    *,
    session_id: str,
    repo_id: str,
    branch: str,
    github_full_name: str,
    actor_user_id: str,
) -> dict[str, Any]:
    state = await get_session_registry(session_id)
    if state and isinstance(state.get("sandbox_id"), str) and state.get("status") in {"ready", "running"}:
        return state
    return await create_session_sandbox(
        session_id=session_id,
        repo_id=repo_id,
        branch=branch,
        github_full_name=github_full_name,
        actor_user_id=actor_user_id,
    )


async def read_session_file(
    *,
    session_id: str,
    path: str,
    max_bytes: int = 300_000,
) -> dict[str, Any]:
    state = await get_session_registry(session_id)
    if not state or not isinstance(state.get("sandbox_id"), str):
        raise RuntimeError("session sandbox not found")

    sandbox = modal.Sandbox.from_id(state["sandbox_id"])
    workdir = str(state.get("workdir") or DEFAULT_WORKDIR)
    bounded_max_bytes = max(1_024, min(max_bytes, 2_000_000))

    script = (
        "import json, os, sys\n"
        "target = sys.argv[1]\n"
        "max_bytes = max(1024, min(int(sys.argv[2]), 2_000_000))\n"
        "workdir = os.path.realpath(os.getcwd())\n"
        "target = target.replace('\\\\\\\\', '/')\n"
        "candidates = []\n"
        "if target:\n"
        "    candidates.append(target)\n"
        "if target.startswith('a/') or target.startswith('b/'):\n"
        "    candidates.append(target[2:])\n"
        "if os.path.isabs(target):\n"
        "    real_target = os.path.realpath(target)\n"
        "    if real_target.startswith(workdir + os.sep):\n"
        "        candidates.append(os.path.relpath(real_target, workdir))\n"
        "chosen = None\n"
        "for candidate in candidates:\n"
        "    norm = os.path.normpath(candidate)\n"
        "    if not norm or norm in {'.', '/'} or norm.startswith('../') or '/../' in norm:\n"
        "        continue\n"
        "    if os.path.isfile(norm):\n"
        "        chosen = norm\n"
        "        break\n"
        "if chosen is None:\n"
        "    print(json.dumps({'ok': False, 'error': 'invalid_path'}))\n"
        "    raise SystemExit(2)\n"
        "with open(chosen, 'rb') as f:\n"
        "    data = f.read(max_bytes + 1)\n"
        "truncated = len(data) > max_bytes\n"
        "if truncated:\n"
        "    data = data[:max_bytes]\n"
        "text = data.decode('utf-8', errors='replace')\n"
        "print(json.dumps({'ok': True, 'path': chosen, 'content': text, 'truncated': truncated, 'size_bytes': len(data)}, ensure_ascii=False))\n"
    )

    process = await maybe_await(
        sandbox.exec(
            "python3",
            "-c",
            script,
            path,
            str(bounded_max_bytes),
            workdir=workdir,
        )
    )
    stdout_text, stderr_text = await asyncio.gather(
        read_stream(getattr(process, "stdout", None)),
        read_stream(getattr(process, "stderr", None)),
    )
    exit_code = int(await maybe_await(process.wait()))

    raw = stdout_text.strip()
    payload: dict[str, Any] = {}
    if raw:
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise RuntimeError(f"invalid file read response: {exc}") from exc

    if exit_code == 0 and payload.get("ok") is True:
        return {
            "path": str(payload.get("path") or path),
            "content": str(payload.get("content") or ""),
            "truncated": bool(payload.get("truncated")),
            "size_bytes": int(payload.get("size_bytes") or 0),
        }

    error_code = str(payload.get("error") or "")
    if error_code == "invalid_path":
        raise FileNotFoundError(str(payload.get("path") or path))

    details = stderr_text.strip() or raw or f"file read failed (exit={exit_code})"
    raise RuntimeError(details[:800])


async def enqueue_turn(payload: dict[str, Any]) -> None:
    await maybe_await(TURN_QUEUE.put(payload))
    await ensure_turn_worker()


async def ensure_turn_worker() -> None:
    global _turn_worker_task
    async with _turn_worker_guard:
        if _turn_worker_task and not _turn_worker_task.done():
            return
        _turn_worker_task = asyncio.create_task(run_turn_worker())


async def run_turn_worker() -> None:
    while True:
        job = await maybe_await(TURN_QUEUE.get(block=False))
        if not job:
            return
        if not isinstance(job, dict):
            continue
        try:
            await process_turn_job(job)
        except Exception as exc:
            session_id = str(job.get("session_id", ""))
            turn_id = str(job.get("turn_id", "")) or None
            if session_id:
                await append_session_event(session_id, "sandbox.error", {"message": str(exc)}, turn_id=turn_id)
                if turn_id:
                    await append_session_event(session_id, "turn.completed", {"status": "failed"}, turn_id=turn_id)


async def process_turn_job(job: dict[str, Any]) -> None:
    session_id = str(job["session_id"])
    turn_id = str(job["turn_id"])
    input_text = str(job["input"])
    model = job.get("model")

    state = await get_session_registry(session_id)
    if not state or not isinstance(state.get("sandbox_id"), str):
        raise RuntimeError("session sandbox not found")

    sandbox = modal.Sandbox.from_id(state["sandbox_id"])
    workdir = str(state.get("workdir") or DEFAULT_WORKDIR)
    await append_session_event(session_id, "turn.phase", {"phase": "thinking"}, turn_id=turn_id)

    codex_thread_id = state.get("codex_thread_id")
    if isinstance(codex_thread_id, str) and codex_thread_id:
        argv = [
            "codex",
            "exec",
            "resume",
            "--json",
            "--skip-git-repo-check",
            "--dangerously-bypass-approvals-and-sandbox",
            codex_thread_id,
            input_text,
        ]
    else:
        argv = [
            "codex",
            "exec",
            "--json",
            "--skip-git-repo-check",
            "--dangerously-bypass-approvals-and-sandbox",
            "--sandbox",
            "danger-full-access",
        ]
        if isinstance(model, str) and model:
            argv += ["-m", model]
        argv += [input_text]

    process = await maybe_await(sandbox.exec(*argv, workdir=workdir))
    started_items: set[str] = set()
    saw_failed = False
    failure_message: str | None = None
    responding_sent = False
    stdout_chunks: list[str] = []
    stderr_chunks: list[str] = []
    pending_file_diffs: dict[str, list[str]] = {}

    async def mark_responding() -> None:
        nonlocal responding_sent
        if responding_sent:
            return
        responding_sent = True
        await append_session_event(session_id, "turn.phase", {"phase": "responding"}, turn_id=turn_id)

    async def on_stdout_line(text: str) -> None:
        nonlocal failure_message, saw_failed
        stdout_chunks.append(text)
        line = text.strip()
        if not line:
            return

        try:
            payload = json.loads(line)
        except json.JSONDecodeError:
            return

        ptype = payload.get("type")
        if ptype == "thread.started":
            thread_id = payload.get("thread_id")
            if isinstance(thread_id, str) and thread_id:
                state["codex_thread_id"] = thread_id
                await put_session_registry(session_id, state)
            return

        if ptype == "item.started":
            item = payload.get("item") if isinstance(payload.get("item"), dict) else {}
            external_id = str(item.get("id") or "")
            if not external_id:
                return

            started_items.add(external_id)
            item_type = str(item.get("type") or "tool")
            mapped_type = normalize_codex_item_type(item_type)
            if mapped_type == "agentMessage":
                return

            await mark_responding()
            file_path, change_count, _ = extract_file_change_fields(item)
            data: dict[str, Any] = {
                "itemType": mapped_type,
                "itemId": external_id,
                "title": codex_item_title(mapped_type),
                "cwd": workdir,
                "status": "running",
            }
            command_text = as_text(item.get("command"))
            if command_text:
                data["command"] = command_text
            if file_path:
                data["filePath"] = file_path
            if change_count is not None:
                data["changeCount"] = change_count

            await append_session_event(session_id, "turn.item.started", data, turn_id=turn_id)
            return

        if ptype == "item.completed":
            item = payload.get("item") if isinstance(payload.get("item"), dict) else {}
            external_id = str(item.get("id") or f"item-{int(time.time() * 1000)}")
            item_type = str(item.get("type") or "tool")
            mapped_type = normalize_codex_item_type(item_type)

            if mapped_type == "agentMessage":
                text_value = as_text(item.get("text"))
                if text_value:
                    await mark_responding()
                    await append_session_event(session_id, "turn.output.delta", {"text": text_value}, turn_id=turn_id)
                return

            file_path, change_count, diff_text = extract_file_change_fields(item)

            if external_id not in started_items:
                await mark_responding()
                start_data: dict[str, Any] = {
                    "itemType": mapped_type,
                    "itemId": external_id,
                    "title": codex_item_title(mapped_type),
                    "status": "running",
                }
                command_text = as_text(item.get("command"))
                if command_text:
                    start_data["command"] = command_text
                if file_path:
                    start_data["filePath"] = file_path
                if change_count is not None:
                    start_data["changeCount"] = change_count
                await append_session_event(session_id, "turn.item.started", start_data, turn_id=turn_id)

            if mapped_type == "commandExecution":
                out = as_text(item.get("aggregated_output"))
                if out:
                    await mark_responding()
                    await append_session_event(
                        session_id,
                        "turn.command.delta",
                        {"itemId": external_id, "text": out, "stream": "stdout"},
                        turn_id=turn_id,
                    )
            elif mapped_type == "fileChange":
                if diff_text:
                    await mark_responding()
                    await append_session_event(
                        session_id,
                        "turn.file.delta",
                        {"itemId": external_id, "text": diff_text, "stream": "stdout"},
                        turn_id=turn_id,
                    )
                else:
                    pending_file_diffs[external_id] = collect_file_change_paths(item)

            status_value = item.get("status")
            normalized_status = (
                "failed"
                if status_value in {"failed", "error"}
                else "completed"
                if status_value in {"completed", "done", None}
                else status_value
            )

            complete_data: dict[str, Any] = {
                "itemType": mapped_type,
                "itemId": external_id,
                "title": codex_item_title(mapped_type),
                "cwd": workdir,
                "status": normalized_status,
                "exitCode": item.get("exit_code"),
            }
            command_text = as_text(item.get("command"))
            if command_text:
                complete_data["command"] = command_text
            if file_path:
                complete_data["filePath"] = file_path
            if change_count is not None:
                complete_data["changeCount"] = change_count
            await append_session_event(session_id, "turn.item.completed", complete_data, turn_id=turn_id)
            return

        if ptype == "turn.completed":
            return

        if ptype == "error":
            message = payload.get("message")
            if isinstance(message, str) and message.strip():
                failure_message = message.strip()
            return

        if ptype == "turn.failed":
            saw_failed = True
            error_obj = payload.get("error")
            message: str | None = None
            if isinstance(error_obj, dict):
                maybe_msg = error_obj.get("message")
                if isinstance(maybe_msg, str) and maybe_msg.strip():
                    message = maybe_msg.strip()
            if not message:
                maybe_msg = payload.get("message")
                if isinstance(maybe_msg, str) and maybe_msg.strip():
                    message = maybe_msg.strip()
            if message:
                failure_message = message
            return

    async def on_stderr_line(text: str) -> None:
        stderr_chunks.append(text)

    await asyncio.gather(
        stream_text_lines(getattr(process, "stdout", None), on_stdout_line),
        stream_text_lines(getattr(process, "stderr", None), on_stderr_line),
    )
    exit_code = int(await maybe_await(process.wait()))

    if pending_file_diffs:
        global_diff_fallback: str | None = None
        for pending_item_id, paths in pending_file_diffs.items():
            if paths:
                diff_fallback = await fetch_git_diff_text(
                    sandbox,
                    workdir=workdir,
                    paths=paths,
                )
            else:
                if global_diff_fallback is None:
                    global_diff_fallback = await fetch_git_diff_text(
                        sandbox,
                        workdir=workdir,
                        paths=None,
                    )
                diff_fallback = global_diff_fallback
            if diff_fallback.strip():
                await mark_responding()
                await append_session_event(
                    session_id,
                    "turn.file.delta",
                    {"itemId": pending_item_id, "text": diff_fallback, "stream": "stdout"},
                    turn_id=turn_id,
                )

    stderr_text = "".join(stderr_chunks)
    if exit_code == 0 and not saw_failed:
        await append_session_event(session_id, "turn.completed", {"status": "completed"}, turn_id=turn_id)
    else:
        message = failure_message or f"Codex command failed (exit={exit_code})."
        if (not failure_message) and stderr_text.strip():
            message = stderr_text.strip().splitlines()[-1][:500]
        if "Missing bearer or basic authentication" in message:
            message = (
                "Codex authentication failed: OPENAI_API_KEY is missing in the sandbox runtime "
                "(or invalid). Update Modal secret `magical-sandbox-secrets` and start a new session."
            )
        await append_session_event(
            session_id,
            "sandbox.error",
            {
                "message": message,
            },
            turn_id=turn_id,
        )
        await append_session_event(session_id, "turn.completed", {"status": "failed"}, turn_id=turn_id)


async def interrupt_turn(session_id: str) -> None:
    state = await get_session_registry(session_id)
    if not state or not isinstance(state.get("sandbox_id"), str):
        return
    sandbox = modal.Sandbox.from_id(state["sandbox_id"])
    with contextlib.suppress(Exception):
        await maybe_await(sandbox.terminate())
    await clear_session_registry(session_id)


async def enqueue_snapshot_refresh(job: dict[str, Any]) -> None:
    await maybe_await(SNAPSHOT_QUEUE.put(job))
    await ensure_snapshot_worker()


async def ensure_snapshot_worker() -> None:
    global _snapshot_worker_task
    async with _snapshot_worker_guard:
        if _snapshot_worker_task and not _snapshot_worker_task.done():
            return
        _snapshot_worker_task = asyncio.create_task(run_snapshot_worker())


async def drain_snapshot_queue_now() -> None:
    await run_snapshot_worker()


async def run_snapshot_worker() -> None:
    while True:
        job = await maybe_await(SNAPSHOT_QUEUE.get(block=False))
        if not job:
            return
        if not isinstance(job, dict):
            continue
        try:
            await process_snapshot_job(job)
        except Exception as exc:
            job_id = str(job.get("job_id") or f"unknown-{int(time.time())}")
            snapshot_stdout(job_id, f"Unhandled snapshot worker error: {exc}")


async def call_control_plane(path: str, payload: dict[str, Any]) -> None:
    base = os.getenv("CONTROL_PLANE_BASE_URL", "").strip()
    internal_token = os.getenv("INTERNAL_API_TOKEN", "").strip()
    if not base or not internal_token:
        raise RuntimeError("CONTROL_PLANE_BASE_URL or INTERNAL_API_TOKEN is not configured in sandbox runtime")
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        f"{base.rstrip('/')}{path}",
        data=body,
        method="POST",
        headers={
            "content-type": "application/json",
            "authorization": f"Bearer {internal_token}",
        },
    )
    last_error: Exception | None = None
    for _ in range(3):
        try:
            await asyncio.to_thread(urllib.request.urlopen, req, timeout=20)
            return
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")
            last_error = RuntimeError(f"control-plane callback failed: {exc.code} {detail}")
        except urllib.error.URLError as exc:
            last_error = RuntimeError(f"control-plane callback network error: {exc.reason}")
        except Exception as exc:  # pragma: no cover - defensive transport guard
            last_error = RuntimeError(f"control-plane callback failed: {exc}")
        await asyncio.sleep(0.5)
    if last_error is not None:
        raise last_error


async def call_control_plane_best_effort(job_id: str, path: str, payload: dict[str, Any]) -> None:
    try:
        await call_control_plane(path, payload)
        await snapshot_log(job_id, f"Synced callback {path}")
    except Exception as exc:
        await snapshot_log(job_id, f"Callback {path} failed: {exc}")


async def process_snapshot_job(job: dict[str, Any]) -> None:
    job_id = str(job["job_id"])
    source = str(job.get("source") or "manual")
    repo_id = str(job.get("repo_id") or DEFAULT_REPO_ID)
    branch = str(job.get("branch") or DEFAULT_BRANCH)
    requested_by_user_id = job.get("requested_by_user_id")
    started_at = now_iso()
    await maybe_await(
        ORCHESTRATOR_STATE.put(
            f"{SNAPSHOT_JOBS_KEY_PREFIX}{job_id}",
            {
                "job_id": job_id,
                "status": "running",
                "source": source,
                "error_message": None,
                "started_at": started_at,
                "finished_at": None,
                "logs": [],
            },
        )
    )
    await maybe_await(
        ORCHESTRATOR_STATE.put(
            SNAPSHOT_LAST_ATTEMPT_KEY,
            {
                "job_id": job_id,
                "status": "building",
                "source": source,
                "error_message": None,
                "started_at": started_at,
                "finished_at": None,
            },
        )
    )
    await snapshot_log(job_id, f"Snapshot job started (repo={repo_id}, branch={branch}, source={source})")
    await call_control_plane_best_effort(
        job_id,
        "/internal/v1/snapshot-jobs/upsert",
        {
            "id": job_id,
            "repoId": repo_id,
            "branch": branch,
            "source": "manual" if source == "manual" else "cron",
            "requestedByUserId": requested_by_user_id,
        },
    )
    await call_control_plane_best_effort(job_id, f"/internal/v1/snapshot-jobs/{job_id}/start", {})

    lock_token = f"{job_id}:{time.time()}"
    acquired = await maybe_await(ORCHESTRATOR_STATE.put(SNAPSHOT_LOCK_KEY, lock_token, skip_if_exists=True))
    if not acquired:
        message = "snapshot lock is currently held by another build"
        finished_at = now_iso()
        await update_snapshot_job_state(
            job_id,
            status="failed",
            source=source,
            error_message=message,
            started_at=started_at,
            finished_at=finished_at,
        )
        await maybe_await(
            ORCHESTRATOR_STATE.put(
                SNAPSHOT_LAST_ATTEMPT_KEY,
                {
                    "job_id": job_id,
                    "status": "failed",
                    "source": source,
                    "error_message": message,
                    "started_at": started_at,
                    "finished_at": finished_at,
                },
            )
        )
        await snapshot_log(job_id, f"Failed before start: {message}")
        await call_control_plane_best_effort(job_id, f"/internal/v1/snapshot-jobs/{job_id}/fail", {"errorMessage": message})
        await call_control_plane_best_effort(
            job_id,
            "/internal/v1/snapshots/fail",
            {
                "id": f"snap-fail-{job_id}",
                "repoId": repo_id,
                "branch": branch,
                "source": "fallback" if source not in {"cron", "manual"} else source,
                "errorMessage": message,
                "createdByUserId": requested_by_user_id,
            },
        )
        return

    started = time.monotonic()
    sandbox: modal.Sandbox | None = None
    try:
        latest = await maybe_await(ORCHESTRATOR_STATE.get(SNAPSHOT_LATEST_KEY))
        if isinstance(latest, dict) and isinstance(latest.get("modal_snapshot_id"), str) and latest["modal_snapshot_id"]:
            base_image = modal.Image.from_id(latest["modal_snapshot_id"])
            await snapshot_log(job_id, f"Using previous snapshot as base image: {latest['modal_snapshot_id']}")
        else:
            base_image = runtime_image()
            await snapshot_log(job_id, "No ready snapshot found; using cold base image")

        sandbox = await maybe_await(
            modal.Sandbox.create(
                "bash",
                "-lc",
                "while true; do sleep 300; done",
                image=base_image,
                timeout=60 * 60 * 3,
                idle_timeout=60 * 20,
                volumes={"/cache/npm": NPM_CACHE_VOLUME},
                env=runtime_env(),
                secrets=runtime_secrets(),
                _experimental_enable_snapshot=True,
            )
        )
        await snapshot_log(job_id, f"Started snapshot sandbox: {sandbox.object_id}")
        workdir = DEFAULT_WORKDIR
        repo_full_name = os.getenv("SNAPSHOT_REPO_FULL_NAME", DEFAULT_REPO_FULL_NAME)

        commands: list[tuple[str, str, str]] = [
            (
                "Refresh repository",
                "\n".join(
                    [
                        "set -euo pipefail",
                        f"mkdir -p {shlex.quote(workdir)}",
                        f"if [ ! -d {shlex.quote(workdir)}/.git ]; then",
                        "  clone_ok=0",
                        "  for attempt in 1 2 3; do",
                        "    if [ -n \"${GITHUB_TOKEN:-}\" ]; then",
                        "      AUTH=$(printf 'x-access-token:%s' \"$GITHUB_TOKEN\" | base64 | tr -d '\\n')",
                        f"      if git -c http.version=HTTP/1.1 -c http.https://github.com/.extraheader=\"Authorization: Basic $AUTH\" clone --depth 1 --branch {shlex.quote(branch)} https://github.com/{shlex.quote(repo_full_name)}.git {shlex.quote(workdir)}; then clone_ok=1; break; fi",
                        "    else",
                        f"      if git -c http.version=HTTP/1.1 clone --depth 1 --branch {shlex.quote(branch)} https://github.com/{shlex.quote(repo_full_name)}.git {shlex.quote(workdir)}; then clone_ok=1; break; fi",
                        "    fi",
                        f"    rm -rf {shlex.quote(workdir)}",
                        "    echo \"clone attempt ${attempt} failed, retrying...\" >&2",
                        "    sleep $((attempt * 2))",
                        "  done",
                        "  if [ \"$clone_ok\" -ne 1 ]; then echo \"clone failed after retries\" >&2; exit 1; fi",
                        "fi",
                        f"cd {shlex.quote(workdir)}",
                        "git config --unset-all http.https://github.com/.extraheader >/dev/null 2>&1 || true",
                        "fetch_ok=0",
                        "for attempt in 1 2 3; do",
                        "  if [ -n \"${GITHUB_TOKEN:-}\" ]; then",
                        "    AUTH=$(printf 'x-access-token:%s' \"$GITHUB_TOKEN\" | base64 | tr -d '\\n')",
                        f"    if git -c http.version=HTTP/1.1 -c http.https://github.com/.extraheader=\"Authorization: Basic $AUTH\" fetch --depth=1 origin {shlex.quote(branch)}; then fetch_ok=1; break; fi",
                        "  else",
                        f"    if git -c http.version=HTTP/1.1 fetch --depth=1 origin {shlex.quote(branch)}; then fetch_ok=1; break; fi",
                        "  fi",
                        "  echo \"fetch attempt ${attempt} failed, retrying...\" >&2",
                        "  sleep $((attempt * 2))",
                        "done",
                        "if [ \"$fetch_ok\" -ne 1 ]; then echo \"fetch failed after retries\" >&2; exit 1; fi",
                        f"git checkout -B {shlex.quote(branch)} origin/{shlex.quote(branch)}",
                    ]
                ),
                DEFAULT_ROOT_WORKDIR,
            ),
            (
                "Ensure ripgrep",
                "\n".join(
                    [
                        "set -euo pipefail",
                        "if ! command -v rg >/dev/null 2>&1; then",
                        "  if command -v apt-get >/dev/null 2>&1; then",
                        "    apt-get update && apt-get install -y ripgrep && rm -rf /var/lib/apt/lists/*",
                        "  elif command -v apk >/dev/null 2>&1; then",
                        "    apk add --no-cache ripgrep",
                        "  elif command -v yum >/dev/null 2>&1; then",
                        "    yum install -y ripgrep",
                        "  else",
                        "    echo 'unable to install ripgrep: no supported package manager' >&2",
                        "    exit 1",
                        "  fi",
                        "fi",
                        "rg --version | head -n 1",
                    ]
                ),
                workdir,
            ),
            ("Doppler setup", "set -euo pipefail\ndoppler setup --project=magical-agt --config=dev --no-interactive", workdir),
            ("Select Node version", "set -euo pipefail\nif command -v nvm >/dev/null 2>&1; then nvm use; fi", workdir),
            ("Install dependencies (npm ci)", "set -euo pipefail\nnpm ci --no-audit --no-fund --prefer-offline --cache /cache/npm", workdir),
            (
                "Install Biome",
                "set -euo pipefail\nBIOME_VERSION=$(node -p \"require('./package.json').devDependencies['@biomejs/biome'].replace('^', '')\")\nnpm install --no-save --prefer-offline --cache /cache/npm \"@biomejs/biome@${BIOME_VERSION}\"",
                workdir,
            ),
            ("Run bootstrap-agent-links", "set -euo pipefail\nnpm run bootstrap-agent-links", workdir),
            ("Run setup-agents", "set -euo pipefail\nnpm run setup-agents", workdir),
            ("Run sync-agents", "set -euo pipefail\nnpm run sync-agents", workdir),
            ("Start local PostgreSQL", build_postgres_bootstrap_command(), DEFAULT_ROOT_WORKDIR),
            ("Run build", "set -euo pipefail\nnpm run build", workdir),
        ]

        for title, command, cmd_workdir in commands:
            await snapshot_log(job_id, f"Running: {title}")
            command_started = time.monotonic()
            process = await maybe_await(sandbox.exec("bash", "-lc", command, workdir=cmd_workdir))
            stdout_text, stderr_text = await asyncio.gather(
                read_stream(getattr(process, "stdout", None)),
                read_stream(getattr(process, "stderr", None)),
            )
            code = int(await maybe_await(process.wait()))
            command_duration = int((time.monotonic() - command_started) * 1000)
            if code != 0:
                details = (stderr_text.strip() or stdout_text.strip() or "unknown error")
                await snapshot_log(job_id, f"{title} failed (exit={code}): {details[:1200]}")
                raise RuntimeError(f"{title} failed: {stderr_text.strip() or stdout_text.strip() or 'unknown error'}")
            await snapshot_log(job_id, f"{title} completed in {command_duration}ms")

        commit_proc = await maybe_await(
            sandbox.exec("bash", "-lc", "git rev-parse HEAD", workdir=workdir)
        )
        commit_sha = (await read_stream(getattr(commit_proc, "stdout", None))).strip() or None
        _ = await maybe_await(commit_proc.wait())
        await snapshot_log(job_id, f"Resolved commit SHA: {commit_sha or 'unknown'}")

        snapshot_timeout = snapshot_filesystem_timeout_seconds()
        await snapshot_log(job_id, f"Creating filesystem snapshot (timeout={snapshot_timeout}s)")
        snapshot_image = await maybe_await(sandbox.snapshot_filesystem(timeout=snapshot_timeout))
        snapshot_id = snapshot_image.object_id
        await snapshot_log(job_id, f"Created filesystem snapshot: {snapshot_id}")

        build_duration_ms = int((time.monotonic() - started) * 1000)
        latest_payload = {
            "modal_snapshot_id": snapshot_id,
            "status": "ready",
            "source": source,
            "created_at": now_iso(),
            "build_duration_ms": build_duration_ms,
            "commit_sha": commit_sha,
            "repo_id": repo_id,
            "branch": branch,
            "job_id": job_id,
            "error_message": None,
        }
        await maybe_await(ORCHESTRATOR_STATE.put(SNAPSHOT_LATEST_KEY, latest_payload))
        finished_at = now_iso()
        await update_snapshot_job_state(
            job_id,
            status="completed",
            source=source,
            error_message=None,
            started_at=started_at,
            finished_at=finished_at,
        )
        await maybe_await(
            ORCHESTRATOR_STATE.put(
                SNAPSHOT_LAST_ATTEMPT_KEY,
                {
                    "job_id": job_id,
                    "status": "ready",
                    "source": source,
                    "error_message": None,
                    "started_at": started_at,
                    "finished_at": finished_at,
                },
            )
        )
        await snapshot_log(job_id, f"Snapshot job completed in {build_duration_ms}ms")

        await call_control_plane_best_effort(
            job_id,
            "/internal/v1/snapshots/ready",
            {
                "id": f"snap-{job_id}",
                "repoId": repo_id,
                "branch": branch,
                "modalSnapshotId": snapshot_id,
                "source": "fallback" if source not in {"cron", "manual"} else source,
                "commitSha": commit_sha,
                "buildDurationMs": build_duration_ms,
                "createdByUserId": requested_by_user_id,
            },
        )
        await call_control_plane_best_effort(job_id, f"/internal/v1/snapshot-jobs/{job_id}/complete", {})
    except Exception as exc:
        message = str(exc)
        finished_at = now_iso()
        await snapshot_log(job_id, f"Snapshot job failed: {message}")
        await update_snapshot_job_state(
            job_id,
            status="failed",
            source=source,
            error_message=message,
            started_at=started_at,
            finished_at=finished_at,
        )
        await maybe_await(
            ORCHESTRATOR_STATE.put(
                SNAPSHOT_LAST_ATTEMPT_KEY,
                {
                    "job_id": job_id,
                    "status": "failed",
                    "source": source,
                    "error_message": message,
                    "started_at": started_at,
                    "finished_at": finished_at,
                },
            )
        )
        await call_control_plane_best_effort(job_id, f"/internal/v1/snapshot-jobs/{job_id}/fail", {"errorMessage": message})
        await call_control_plane_best_effort(
            job_id,
            "/internal/v1/snapshots/fail",
            {
                "id": f"snap-fail-{job_id}",
                "repoId": repo_id,
                "branch": branch,
                "source": "fallback" if source not in {"cron", "manual"} else source,
                "errorMessage": message,
                "createdByUserId": requested_by_user_id,
            },
        )
    finally:
        if sandbox is not None:
            with contextlib.suppress(Exception):
                await maybe_await(sandbox.terminate())
            await snapshot_log(job_id, f"Terminated snapshot sandbox: {sandbox.object_id}")
        current_lock = await maybe_await(ORCHESTRATOR_STATE.get(SNAPSHOT_LOCK_KEY))
        if current_lock == lock_token:
            await maybe_await(ORCHESTRATOR_STATE.pop(SNAPSHOT_LOCK_KEY, None))
            await snapshot_log(job_id, "Released snapshot lock")


async def get_snapshot_latest_status() -> dict[str, Any]:
    latest = await maybe_await(ORCHESTRATOR_STATE.get(SNAPSHOT_LATEST_KEY))
    last_attempt = await maybe_await(ORCHESTRATOR_STATE.get(SNAPSHOT_LAST_ATTEMPT_KEY))
    in_progress = False
    lock_value = await maybe_await(ORCHESTRATOR_STATE.get(SNAPSHOT_LOCK_KEY))
    if lock_value:
        in_progress = True
    if isinstance(last_attempt, dict):
        status = str(last_attempt.get("status") or "missing")
        return {
            "snapshot_id": latest.get("modal_snapshot_id") if isinstance(latest, dict) else None,
            "status": status,
            "created_at": latest.get("created_at") if isinstance(latest, dict) else None,
            "source": last_attempt.get("source") or (latest.get("source") if isinstance(latest, dict) else None),
            "build_duration_ms": latest.get("build_duration_ms") if isinstance(latest, dict) else None,
            "commit_sha": latest.get("commit_sha") if isinstance(latest, dict) else None,
            "in_progress": in_progress,
            "job_id": last_attempt.get("job_id"),
            "error_message": last_attempt.get("error_message"),
            "started_at": last_attempt.get("started_at"),
            "finished_at": last_attempt.get("finished_at"),
        }
    if not isinstance(latest, dict):
        return {
            "snapshot_id": None,
            "status": "missing",
            "created_at": None,
            "source": None,
            "build_duration_ms": None,
            "commit_sha": None,
            "in_progress": in_progress,
            "job_id": None,
            "error_message": None,
            "started_at": None,
            "finished_at": None,
        }
    return {
        "snapshot_id": latest.get("modal_snapshot_id"),
        "status": latest.get("status", "ready"),
        "created_at": latest.get("created_at"),
        "source": latest.get("source"),
        "build_duration_ms": latest.get("build_duration_ms"),
        "commit_sha": latest.get("commit_sha"),
        "in_progress": in_progress,
        "job_id": latest.get("job_id"),
        "error_message": latest.get("error_message"),
        "started_at": None,
        "finished_at": None,
    }


async def get_snapshot_job_status(job_id: str) -> dict[str, Any] | None:
    job = await maybe_await(ORCHESTRATOR_STATE.get(f"{SNAPSHOT_JOBS_KEY_PREFIX}{job_id}"))
    if isinstance(job, dict):
        return job
    return None
