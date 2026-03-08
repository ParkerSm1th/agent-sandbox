import asyncio
import base64
import contextlib
import os
import shlex
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Awaitable, Callable, TypeVar

from .bridge import BridgeError, CodexBridge
from .types import RuntimeEvent

REQUIRED_SETUP_ENV_VARS = ("TURBO_TEAM", "TURBO_TOKEN", "DOPPLER_TOKEN")
T = TypeVar("T")


def build_validate_env_command() -> str:
    required = " ".join(REQUIRED_SETUP_ENV_VARS)
    script = (
        "set -euo pipefail\n"
        f"for key in {required}; do\n"
        '  if [ -z "${!key:-}" ]; then echo "missing required env: $key" >&2; exit 1; fi\n'
        "done\n"
        "echo 'required env present'\n"
    )
    return f"bash -lc {shlex.quote(script)}"


def build_nvm_use_command() -> str:
    script = (
        "set -euo pipefail\n"
        'if [ -n "${NVM_DIR:-}" ] && [ -s "${NVM_DIR}/nvm.sh" ]; then\n'
        '  . "${NVM_DIR}/nvm.sh"\n'
        "fi\n"
        'if command -v nvm >/dev/null 2>&1; then\n'
        "  nvm use\n"
        "else\n"
        "  echo 'nvm not found; using current node'\n"
        "fi\n"
    )
    return f"bash -lc {shlex.quote(script)}"


def build_doppler_setup_command() -> str:
    return "bash -lc " + shlex.quote("set -euo pipefail\n" "doppler setup --project=magical-agt --config=dev --no-interactive\n")


def build_npm_ci_command() -> str:
    return "bash -lc " + shlex.quote(
        "set -euo pipefail\n"
        "npm ci --no-audit --no-fund --prefer-offline --cache /cache/npm\n"
    )


def build_biome_install_command() -> str:
    script = (
        "set -euo pipefail\n"
        "BIOME_VERSION=$(node -p \"require('./package.json').devDependencies['@biomejs/biome'].replace('^', '')\")\n"
        'npm install --no-save --prefer-offline --cache /cache/npm "@biomejs/biome@${BIOME_VERSION}"\n'
    )
    return f"bash -lc {shlex.quote(script)}"


def build_npm_run_command(script_name: str) -> str:
    script = f"set -euo pipefail\nnpm run {script_name}\n"
    return f"bash -lc {shlex.quote(script)}"


def build_preflight_command() -> str:
    script = (
        "set -euo pipefail\n"
        "echo \"workspace: $(pwd)\"\n"
        "for bin in git node npm codex doppler; do\n"
        "  if command -v \"$bin\" >/dev/null 2>&1; then\n"
        "    echo \"$bin: $(command -v \"$bin\")\"\n"
        "  else\n"
        "    echo \"missing required binary: $bin\" >&2\n"
        "    exit 1\n"
        "  fi\n"
        "done\n"
        "echo \"node version: $(node -v)\"\n"
        "echo \"npm version: $(npm -v)\"\n"
    )
    return f"bash -lc {shlex.quote(script)}"


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def bool_env(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.lower() not in {"0", "false", "no", "off"}


@dataclass
class SessionSupervisor:
    session_id: str
    repo_id: str
    branch: str
    github_full_name: str | None = None
    bootstrap_command: str | None = None
    status: str = "starting"
    thread_id: str | None = None
    active_turn_id: str | None = None
    active_codex_turn_id: str | None = None
    _bridge: CodexBridge | None = None
    _next_seq: int = 1
    _events: list[RuntimeEvent] = field(default_factory=list)
    _lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    _turn_id_map: dict[str, str] = field(default_factory=dict)
    _turn_phase: dict[str, str] = field(default_factory=dict)
    _startup_item_counter: int = 0

    @property
    def workdir(self) -> Path:
        root = Path(os.getenv("SANDBOX_WORKSPACE_ROOT", "/tmp/magical-sessions"))
        return root / self.session_id

    async def start(self) -> None:
        self.workdir.mkdir(parents=True, exist_ok=True)
        await self._run_bootstrap(build_preflight_command(), title="Preflight checks")
        cloned = await self._clone_repo_if_needed()
        setup_marker = self.workdir / ".magical_setup_complete"
        should_setup = cloned or not setup_marker.exists()
        if should_setup:
            await self._run_bootstrap(build_validate_env_command(), title="Validate setup env")
            await self._run_bootstrap(build_doppler_setup_command(), title="Doppler setup")
            await self._run_bootstrap(build_nvm_use_command(), title="Select Node version")
            await self._run_bootstrap(build_npm_ci_command(), title="Install dependencies (npm ci)")
            await self._run_bootstrap(build_biome_install_command(), title="Install Biome")
            await self._run_bootstrap(build_npm_run_command("bootstrap-agent-links"), title="Run bootstrap-agent-links")
            await self._run_bootstrap(build_npm_run_command("setup-agents"), title="Run setup-agents")
            await self._run_bootstrap(build_npm_run_command("sync-agents"), title="Run sync-agents")
            setup_marker.write_text(now_iso(), encoding="utf-8")
        else:
            await self._run_startup_step(
                title="Setup workspace",
                detail="Setup already completed for this session workspace; skipping.",
                func=lambda: self._noop(),
            )

        if self.bootstrap_command:
            await self._run_bootstrap(self.bootstrap_command, title="Bootstrap command")

        bridge = await self._run_startup_step_with_result(
            title="Start Codex bridge",
            detail=f"Launching codex app-server in {self.workdir}",
            func=self._start_bridge,
        )

        sandbox_mode = os.getenv("CODEX_SANDBOX_MODE", "danger-full-access")
        model = os.getenv("CODEX_MODEL")
        ephemeral = bool_env("CODEX_EPHEMERAL", True)

        thread_id, _ = await self._run_startup_step_with_result(
            title="Create Codex thread",
            detail="Creating initial codex thread for this session",
            func=lambda: bridge.thread_start(
                cwd=str(self.workdir),
                sandbox_mode=sandbox_mode,
                model=model,
                ephemeral=ephemeral,
                approval_policy="never",
            ),
        )

        self._bridge = bridge
        self.thread_id = thread_id
        self.status = "ready"

    async def stop(self) -> None:
        self.status = "stopping"
        if self._bridge:
            await self._bridge.stop()
            self._bridge = None
        self.status = "stopped"

    def mark_start_failure(self, message: str) -> None:
        self.status = "failed"
        self._append_event(None, "sandbox.error", {"message": message, "lifecycle": "startup"})

    async def start_turn(
        self,
        turn_id: str,
        input_text: str,
        *,
        model: str | None = None,
        reasoning_effort: str | None = None,
    ) -> None:
        bridge = self._bridge
        thread_id = self.thread_id

        if bridge is None or thread_id is None:
            raise BridgeError("session supervisor is not ready")

        async with self._lock:
            if self.active_turn_id is not None:
                raise BridgeError("a turn is already in progress")
            self.active_turn_id = turn_id
            self.active_codex_turn_id = None
            self.status = "running"

        try:
            codex_turn_id = await bridge.turn_start(
                thread_id=thread_id,
                input_text=input_text,
                approval_policy="never",
                model=model,
                reasoning_effort=reasoning_effort,
            )
        except Exception:
            async with self._lock:
                self._append_event(
                    turn_id,
                    "sandbox.error",
                    {"message": "Failed to start turn in codex app-server."},
                )
                self._append_event(turn_id, "turn.completed", {"status": "failed"})
                self.active_turn_id = None
                self.active_codex_turn_id = None
                self.status = "failed"
            raise

        async with self._lock:
            self.active_codex_turn_id = codex_turn_id
            self._turn_id_map[codex_turn_id] = turn_id

    async def interrupt_turn(self, turn_id: str | None = None) -> None:
        bridge = self._bridge
        thread_id = self.thread_id
        if bridge is None or thread_id is None:
            raise BridgeError("session supervisor is not ready")

        async with self._lock:
            active_turn_id = self.active_turn_id
            active_codex_turn_id = self.active_codex_turn_id

        if active_turn_id is None:
            return

        if turn_id is not None and turn_id != active_turn_id:
            return

        if active_codex_turn_id:
            with contextlib.suppress(Exception):
                await bridge.turn_interrupt(thread_id=thread_id, turn_id=active_codex_turn_id)

        async with self._lock:
            self._append_event(active_turn_id, "turn.interrupted", {"reason": "user_request"})
            self.active_turn_id = None
            self.active_codex_turn_id = None
            self.status = "interrupted"

    async def get_events(self, after_seq: int = 0, limit: int = 100) -> list[RuntimeEvent]:
        async with self._lock:
            return [event for event in self._events if event.seq > after_seq][:limit]

    async def _on_bridge_notification(self, method: str, params: dict[str, Any]) -> None:
        async with self._lock:
            turn_id = self._resolve_turn_id(params)

            if method == "turn/started":
                return

            if method == "item/started":
                item = params.get("item")
                if isinstance(item, dict) and turn_id:
                    item_type = str(item.get("type", ""))
                    self._append_event(turn_id, "turn.item.started", _summarize_item(item))
                    if item_type == "reasoning":
                        self._emit_phase(turn_id, "thinking")
                    elif item_type in {"agentMessage", "commandExecution", "fileChange"}:
                        self._emit_phase(turn_id, "responding")
                return

            if method == "item/completed":
                item = params.get("item")
                if isinstance(item, dict) and turn_id:
                    self._append_event(turn_id, "turn.item.completed", _summarize_item(item))
                return

            if method == "item/agentMessage/delta" and turn_id:
                self._emit_phase(turn_id, "responding")
                self._append_event(
                    turn_id,
                    "turn.output.delta",
                    {
                        "text": str(params.get("delta", "")),
                        "itemId": params.get("itemId"),
                    },
                )
                return

            if method == "item/commandExecution/outputDelta" and turn_id:
                self._emit_phase(turn_id, "responding")
                self._append_event(
                    turn_id,
                    "turn.command.delta",
                    {
                        "text": str(params.get("delta", "")),
                        "itemId": params.get("itemId"),
                    },
                )
                return

            if method == "item/fileChange/outputDelta" and turn_id:
                self._emit_phase(turn_id, "responding")
                self._append_event(
                    turn_id,
                    "turn.file.delta",
                    {
                        "text": str(params.get("delta", "")),
                        "itemId": params.get("itemId"),
                    },
                )
                return

            if method == "turn/diff/updated" and turn_id:
                self._append_event(turn_id, "turn.diff.updated", {"diff": params.get("diff")})
                return

            if method == "turn/completed" and turn_id:
                turn = params.get("turn") if isinstance(params.get("turn"), dict) else {}
                status = str(turn.get("status", "completed"))
                if status == "completed":
                    self._append_event(turn_id, "turn.completed", {"status": "completed"})
                    self.status = "ready"
                elif status == "interrupted":
                    self._append_event(turn_id, "turn.interrupted", {"reason": "runtime_interrupt"})
                    self.status = "interrupted"
                else:
                    error = turn.get("error")
                    self._append_event(
                        turn_id,
                        "sandbox.error",
                        {"message": _extract_turn_error_message(error)},
                    )
                    self._append_event(turn_id, "turn.completed", {"status": "failed"})
                    self.status = "failed"

                self.active_turn_id = None
                self.active_codex_turn_id = None
                return

            if method == "error":
                message = _extract_turn_error_message(params.get("error"))
                self._append_event(turn_id, "sandbox.error", {"message": message, "willRetry": params.get("willRetry")})
                return

    async def _run_bootstrap(self, command: str, *, title: str) -> None:
        exit_code, stdout, stderr = await self._run_command_with_events(
            command=command,
            title=title,
            cwd=str(self.workdir),
        )
        if exit_code != 0:
            raise BridgeError(
                "bootstrap command failed: "
                f"exit={exit_code} stdout={stdout} stderr={stderr}"
            )

    async def _noop(self) -> None:
        return

    async def _start_bridge(self) -> CodexBridge:
        bridge = CodexBridge(
            cwd=str(self.workdir),
            notification_handler=self._on_bridge_notification,
        )
        await bridge.start()
        return bridge

    async def _run_startup_step(self, *, title: str, detail: str, func: Callable[[], Awaitable[None]]) -> None:
        await self._run_startup_step_with_result(title=title, detail=detail, func=func)

    async def _run_startup_step_with_result(
        self,
        *,
        title: str,
        detail: str,
        func: Callable[[], Awaitable[T]],
    ) -> T:
        item_id = self._next_startup_item_id()
        self._append_event(
            None,
            "turn.item.started",
            {
                "itemType": "commandExecution",
                "itemId": item_id,
                "title": title,
                "command": detail,
                "cwd": str(self.workdir),
                "status": "running",
                "lifecycle": "startup",
            },
        )
        started = time.monotonic()
        try:
            result = await func()
            status = "completed"
            self._append_event(
                None,
                "turn.item.completed",
                {
                    "itemType": "commandExecution",
                    "itemId": item_id,
                    "title": title,
                    "command": detail,
                    "cwd": str(self.workdir),
                    "status": status,
                    "exitCode": 0,
                    "durationMs": int((time.monotonic() - started) * 1000),
                    "lifecycle": "startup",
                },
            )
            return result
        except Exception as exc:
            self._append_event(
                None,
                "turn.command.delta",
                {
                    "itemId": item_id,
                    "text": f"{type(exc).__name__}: {exc}\n",
                    "stream": "stderr",
                    "lifecycle": "startup",
                },
            )
            self._append_event(
                None,
                "turn.item.completed",
                {
                    "itemType": "commandExecution",
                    "itemId": item_id,
                    "title": title,
                    "command": detail,
                    "cwd": str(self.workdir),
                    "status": "failed",
                    "exitCode": 1,
                    "durationMs": int((time.monotonic() - started) * 1000),
                    "lifecycle": "startup",
                },
            )
            raise

    def _next_startup_item_id(self) -> str:
        self._startup_item_counter += 1
        return f"startup-cmd-{self._startup_item_counter}"

    async def _run_command_with_events(
        self,
        *,
        command: str,
        title: str,
        cwd: str,
        env: dict[str, str] | None = None,
        argv: list[str] | None = None,
    ) -> tuple[int, str, str]:
        item_id = self._next_startup_item_id()
        self._append_event(
            None,
            "turn.item.started",
            {
                "itemType": "commandExecution",
                "itemId": item_id,
                "title": title,
                "command": command,
                "cwd": cwd,
                "status": "running",
                "lifecycle": "startup",
            },
        )

        started = time.monotonic()
        process_env = os.environ.copy()
        if env:
            process_env.update(env)

        if argv is None:
            process = await asyncio.create_subprocess_shell(
                command,
                cwd=cwd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=process_env,
            )
        else:
            process = await asyncio.create_subprocess_exec(
                *argv,
                cwd=cwd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=process_env,
            )

        stdout_chunks: list[str] = []
        stderr_chunks: list[str] = []

        async def pump(stream: asyncio.StreamReader | None, sink: list[str], stream_name: str) -> None:
            if stream is None:
                return
            while True:
                chunk = await stream.readline()
                if not chunk:
                    break
                text = chunk.decode(errors="replace")
                sink.append(text)
                self._append_event(
                    None,
                    "turn.command.delta",
                    {
                        "itemId": item_id,
                        "text": text,
                        "stream": stream_name,
                        "lifecycle": "startup",
                    },
                )

        await asyncio.gather(
            pump(process.stdout, stdout_chunks, "stdout"),
            pump(process.stderr, stderr_chunks, "stderr"),
        )

        exit_code = await process.wait()
        duration_ms = int((time.monotonic() - started) * 1000)
        status = "completed" if exit_code == 0 else "failed"
        self._append_event(
            None,
            "turn.item.completed",
            {
                "itemType": "commandExecution",
                "itemId": item_id,
                "title": title,
                "command": command,
                "cwd": cwd,
                "status": status,
                "exitCode": exit_code,
                "durationMs": duration_ms,
                "lifecycle": "startup",
            },
        )

        return exit_code, "".join(stdout_chunks), "".join(stderr_chunks)

    async def _clone_repo_if_needed(self) -> bool:
        repo_full_name = self.github_full_name or os.getenv("DEFAULT_GITHUB_FULL_NAME", "getmagical/magical")
        repo_full_name = repo_full_name.strip()
        if not repo_full_name:
            await self._run_startup_step(
                title="Clone repository",
                detail="No repository configured for this session; skipping clone.",
                func=lambda: self._noop(),
            )
            return False

        git_dir = self.workdir / ".git"
        if git_dir.exists():
            await self._run_startup_step(
                title="Clone repository",
                detail="Repository already present in workspace; skipping clone.",
                func=lambda: self._noop(),
            )
            return False

        if any(self.workdir.iterdir()):
            raise BridgeError(
                f"workspace {self.workdir} exists but is not a git checkout; refusing to continue"
            )

        branch = self.branch.strip() or os.getenv("DEFAULT_REPO_BRANCH", "develop")
        clone_url = f"https://github.com/{repo_full_name}.git"
        token = os.getenv("GITHUB_TOKEN", "").strip()
        env = os.environ.copy()
        env["GIT_TERMINAL_PROMPT"] = "0"

        cmd = [
            "git",
            "clone",
            "--depth",
            "1",
            "--branch",
            branch,
            clone_url,
            str(self.workdir),
        ]

        if token:
            basic = base64.b64encode(f"x-access-token:{token}".encode("utf-8")).decode("ascii")
            cmd = [
                "git",
                "-c",
                f"http.https://github.com/.extraheader=Authorization: Basic {basic}",
                "clone",
                "--depth",
                "1",
                "--branch",
                branch,
                clone_url,
                str(self.workdir),
            ]

        command_display = shlex.join([
            "git",
            "clone",
            "--depth",
            "1",
            "--branch",
            branch,
            clone_url,
            str(self.workdir),
        ])
        if token:
            command_display = (
                "git -c http.https://github.com/.extraheader=Authorization: Basic *** "
                f"clone --depth 1 --branch {branch} {clone_url} {self.workdir}"
            )

        exit_code, _, stderr_text = await self._run_command_with_events(
            command=command_display,
            title="Clone repository",
            cwd="/",
            env=env,
            argv=cmd,
        )
        if exit_code != 0:
            clean_stderr = stderr_text.strip()
            last_line = clean_stderr.splitlines()[-1] if clean_stderr else "unknown git error"
            raise BridgeError(f"failed to clone repo {repo_full_name}@{branch}: {last_line}")
        return True

    def _append_event(self, turn_id: str | None, event_type: str, data: dict[str, Any]) -> None:
        event = RuntimeEvent(
            seq=self._next_seq,
            ts=now_iso(),
            turn_id=turn_id,
            type=event_type,
            data=data,
        )
        self._events.append(event)
        self._next_seq += 1

    def _emit_phase(self, turn_id: str, phase: str) -> None:
        if self._turn_phase.get(turn_id) == phase:
            return
        self._turn_phase[turn_id] = phase
        self._append_event(turn_id, "turn.phase", {"phase": phase})

    def _resolve_turn_id(self, params: dict[str, Any]) -> str | None:
        codex_turn_id = params.get("turnId")
        if isinstance(codex_turn_id, str):
            mapped = self._turn_id_map.get(codex_turn_id)
            if mapped:
                return mapped

            # first turn notification can arrive before turn/start response
            if self.active_turn_id and self.active_codex_turn_id is None:
                self.active_codex_turn_id = codex_turn_id
                self._turn_id_map[codex_turn_id] = self.active_turn_id
                return self.active_turn_id

        return self.active_turn_id


def _extract_turn_error_message(error: Any) -> str:
    if isinstance(error, dict):
        message = error.get("message")
        if isinstance(message, str) and message:
            return message
    return "Codex runtime error."


def _summarize_item(item: dict[str, Any]) -> dict[str, Any]:
    item_type = str(item.get("type", "unknown"))
    summary: dict[str, Any] = {
        "itemType": item_type,
        "itemId": item.get("id"),
    }

    if item_type == "commandExecution":
        summary["title"] = "Command"
        summary["command"] = item.get("command")
        summary["cwd"] = item.get("cwd")
        summary["status"] = item.get("status")
        summary["exitCode"] = item.get("exitCode")
        summary["durationMs"] = item.get("durationMs")
        return summary

    if item_type == "fileChange":
        summary["title"] = "File Change"
        summary["status"] = item.get("status")
        changes = item.get("changes")
        if isinstance(changes, list):
            summary["changeCount"] = len(changes)
        return summary

    if item_type == "mcpToolCall":
        summary["title"] = "Tool Call"
        summary["status"] = item.get("status")
        summary["server"] = item.get("server")
        summary["tool"] = item.get("tool")
        return summary

    if item_type == "webSearch":
        summary["title"] = "Web Search"
        summary["query"] = item.get("query")
        return summary

    if item_type == "reasoning":
        summary["title"] = "Reasoning"
        return summary

    if item_type == "plan":
        summary["title"] = "Plan"
        summary["text"] = item.get("text")
        return summary

    if item_type == "agentMessage":
        summary["title"] = "Assistant Message"
        return summary

    if item_type == "userMessage":
        summary["title"] = "User Message"
        return summary

    summary["title"] = item_type
    return summary
