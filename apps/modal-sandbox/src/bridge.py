import asyncio
import contextlib
import json
import logging
import os
import shlex
import shutil
from collections.abc import Awaitable, Callable
from typing import Any


logger = logging.getLogger(__name__)


class BridgeError(RuntimeError):
    pass


NotificationHandler = Callable[[str, dict[str, Any]], Awaitable[None] | None]


def resolve_app_server_command() -> str:
    explicit = os.getenv("CODEX_APP_SERVER_CMD")
    if explicit and explicit.strip():
        return explicit.strip()

    if shutil.which("codex"):
        return "codex app-server"

    if shutil.which("npx"):
        return "npx -y @openai/codex app-server"

    if shutil.which("pnpm"):
        return "pnpm dlx @openai/codex app-server"

    return "codex app-server"


class CodexBridge:
    def __init__(
        self,
        *,
        cwd: str,
        command: str | None = None,
        env: dict[str, str] | None = None,
        notification_handler: NotificationHandler | None = None,
    ) -> None:
        self._cwd = cwd
        self._command = command or resolve_app_server_command()
        self._env = os.environ.copy()
        if env:
            self._env.update(env)

        self._notification_handler = notification_handler
        self._process: asyncio.subprocess.Process | None = None
        self._stdout_task: asyncio.Task[None] | None = None
        self._stderr_task: asyncio.Task[None] | None = None
        self._next_id = 1
        self._pending: dict[int, asyncio.Future[Any]] = {}
        self._write_lock = asyncio.Lock()

    async def start(self) -> None:
        if self._process is not None:
            return

        argv = shlex.split(self._command)
        if not argv:
            raise BridgeError("CODEX_APP_SERVER_CMD is empty")
        try:
            self._process = await asyncio.create_subprocess_exec(
                *argv,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                cwd=self._cwd,
                env=self._env,
            )
        except FileNotFoundError as exc:
            raise BridgeError(
                "Codex app-server command not found. "
                "Ensure `codex` is installed in the container or set CODEX_APP_SERVER_CMD."
            ) from exc

        if self._process.stdin is None or self._process.stdout is None or self._process.stderr is None:
            raise BridgeError("Failed to start codex app-server stdio pipes")

        self._stdout_task = asyncio.create_task(self._read_stdout_loop())
        self._stderr_task = asyncio.create_task(self._read_stderr_loop())

        await self.call(
            "initialize",
            {
                "clientInfo": {"name": "magical-modal-sandbox", "version": "0.1.0"},
                "capabilities": {"experimentalApi": True},
            },
        )

        api_key = self._env.get("OPENAI_API_KEY", "").strip()
        if api_key:
            try:
                await self.call("loginApiKey", {"apiKey": api_key}, timeout_seconds=30)
            except Exception as exc:
                raise BridgeError(f"loginApiKey failed: {exc}") from exc

    async def stop(self) -> None:
        process = self._process
        if process is None:
            return

        self._process = None

        for future in self._pending.values():
            if not future.done():
                future.set_exception(BridgeError("bridge stopped"))
        self._pending.clear()

        if process.returncode is None:
            process.terminate()
            try:
                await asyncio.wait_for(process.wait(), timeout=3)
            except asyncio.TimeoutError:
                process.kill()
                await process.wait()

        for task in (self._stdout_task, self._stderr_task):
            if task:
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task

        self._stdout_task = None
        self._stderr_task = None

    async def call(self, method: str, params: dict[str, Any], timeout_seconds: float = 120) -> Any:
        if self._process is None or self._process.stdin is None:
            raise BridgeError("codex bridge is not started")

        request_id = self._next_id
        self._next_id += 1

        future: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future

        payload = {
            "jsonrpc": "2.0",
            "id": request_id,
            "method": method,
            "params": params,
        }

        async with self._write_lock:
            self._process.stdin.write((json.dumps(payload) + "\n").encode("utf-8"))
            await self._process.stdin.drain()

        try:
            return await asyncio.wait_for(future, timeout=timeout_seconds)
        except asyncio.TimeoutError as exc:
            self._pending.pop(request_id, None)
            raise BridgeError(f"Timed out waiting for response to {method}") from exc

    async def thread_start(
        self,
        *,
        cwd: str,
        approval_policy: str = "never",
        sandbox_mode: str = "danger-full-access",
        model: str | None = None,
        ephemeral: bool = True,
    ) -> tuple[str, dict[str, Any]]:
        params: dict[str, Any] = {
            "cwd": cwd,
            "approvalPolicy": approval_policy,
            "sandbox": sandbox_mode,
            "ephemeral": ephemeral,
            "experimentalRawEvents": False,
        }
        if model:
            params["model"] = model

        result = await self.call("thread/start", params, timeout_seconds=180)
        thread = result.get("thread") if isinstance(result, dict) else None
        thread_id = thread.get("id") if isinstance(thread, dict) else None
        if not isinstance(thread_id, str) or not thread_id:
            raise BridgeError(f"thread/start returned invalid payload: {result!r}")
        return thread_id, result

    async def turn_start(
        self,
        *,
        thread_id: str,
        input_text: str,
        approval_policy: str = "never",
        model: str | None = None,
        reasoning_effort: str | None = None,
    ) -> str:
        params: dict[str, Any] = {
            "threadId": thread_id,
            "input": [{"type": "text", "text": input_text, "text_elements": []}],
            "approvalPolicy": approval_policy,
        }
        if model:
            params["model"] = model
        if reasoning_effort:
            params["reasoningEffort"] = reasoning_effort

        result = await self.call(
            "turn/start",
            params,
            timeout_seconds=180,
        )

        turn = result.get("turn") if isinstance(result, dict) else None
        turn_id = turn.get("id") if isinstance(turn, dict) else None
        if not isinstance(turn_id, str) or not turn_id:
            raise BridgeError(f"turn/start returned invalid payload: {result!r}")
        return turn_id

    async def turn_interrupt(self, *, thread_id: str, turn_id: str) -> None:
        await self.call(
            "turn/interrupt",
            {
                "threadId": thread_id,
                "turnId": turn_id,
            },
            timeout_seconds=30,
        )

    async def _read_stdout_loop(self) -> None:
        if self._process is None or self._process.stdout is None:
            return

        while True:
            line = await self._process.stdout.readline()
            if not line:
                break

            text = line.decode("utf-8").strip()
            if not text:
                continue

            try:
                message = json.loads(text)
            except json.JSONDecodeError:
                logger.warning("Ignoring non-JSON bridge output: %s", text)
                continue

            await self._handle_message(message)

        self._fail_all_pending("codex app-server exited")

    async def _read_stderr_loop(self) -> None:
        if self._process is None or self._process.stderr is None:
            return

        while True:
            line = await self._process.stderr.readline()
            if not line:
                break

            text = line.decode("utf-8", errors="replace").rstrip()
            if text:
                logger.info("codex-app-server: %s", text)

    async def _handle_message(self, message: dict[str, Any]) -> None:
        has_id = "id" in message
        has_method = "method" in message

        if has_id and has_method:
            await self._handle_server_request(message)
            return

        if has_id and not has_method:
            self._handle_response(message)
            return

        if has_method and not has_id:
            await self._handle_notification(message)

    def _handle_response(self, message: dict[str, Any]) -> None:
        raw_id = message.get("id")
        if not isinstance(raw_id, int):
            return

        future = self._pending.pop(raw_id, None)
        if future is None or future.done():
            return

        if "error" in message and message["error"] is not None:
            future.set_exception(BridgeError(f"RPC error: {message['error']}"))
            return

        future.set_result(message.get("result"))

    async def _handle_notification(self, message: dict[str, Any]) -> None:
        if not self._notification_handler:
            return

        method = message.get("method")
        params = message.get("params")
        if not isinstance(method, str) or not isinstance(params, dict):
            return

        result = self._notification_handler(method, params)
        if asyncio.iscoroutine(result):
            await result

    async def _handle_server_request(self, message: dict[str, Any]) -> None:
        if self._process is None or self._process.stdin is None:
            return

        request_id = message.get("id")
        method = message.get("method")
        params = message.get("params")

        if not isinstance(request_id, int) or not isinstance(method, str):
            return

        if not isinstance(params, dict):
            params = {}

        try:
            result = self._auto_approve_result(method)
            response = {"jsonrpc": "2.0", "id": request_id, "result": result}
        except Exception as exc:  # pragma: no cover - defensive fallback
            response = {
                "jsonrpc": "2.0",
                "id": request_id,
                "error": {"code": -32000, "message": str(exc)},
            }

        async with self._write_lock:
            self._process.stdin.write((json.dumps(response) + "\n").encode("utf-8"))
            await self._process.stdin.drain()

    def _auto_approve_result(self, method: str) -> dict[str, Any]:
        if method == "item/commandExecution/requestApproval":
            return {"decision": "accept"}
        if method == "item/fileChange/requestApproval":
            return {"decision": "accept"}
        if method == "item/tool/requestUserInput":
            return {"answers": {}}
        if method == "item/tool/call":
            return {
                "success": False,
                "contentItems": [
                    {
                        "type": "inputText",
                        "text": "Dynamic tool calls are disabled in magical-modal-sandbox.",
                    }
                ],
            }

        # Legacy request methods from v1 protocol.
        if method in {"execCommandApproval", "applyPatchApproval"}:
            return {"decision": "approved"}

        if method == "account/chatgptAuthTokens/refresh":
            return {}

        return {}

    def _fail_all_pending(self, reason: str) -> None:
        for request_id, future in list(self._pending.items()):
            if not future.done():
                future.set_exception(BridgeError(reason))
            self._pending.pop(request_id, None)
