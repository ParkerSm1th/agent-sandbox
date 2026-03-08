import asyncio
import os
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query, Request

from .bridge import BridgeError
from .orchestrator import (
    append_session_event,
    clear_session_registry,
    ensure_session,
    enqueue_snapshot_refresh,
    enqueue_turn,
    get_session_events,
    get_session_registry,
    get_snapshot_job_status,
    get_snapshot_latest_status,
    read_session_file,
    interrupt_turn as orchestrator_interrupt_turn,
)
from .supervisor import SessionSupervisor
from .types import (
    EventsResponse,
    InterruptRequest,
    OrchestratorSessionEnsureRequest,
    OrchestratorSnapshotRefreshRequest,
    OrchestratorTurnEnqueueRequest,
    OrchestratorTurnInterruptRequest,
    SandboxStatus,
    SnapshotJobResponse,
    SnapshotLatestResponse,
    StartSandboxRequest,
    StopSandboxRequest,
    TurnRequest,
)

app = FastAPI(title="magical-modal-sandbox")
_supervisors: dict[str, SessionSupervisor] = {}
_supervisors_lock = asyncio.Lock()


def _is_authorized(request: Request) -> bool:
    expected = os.getenv("SANDBOX_API_TOKEN")
    if not expected:
        return True
    return request.headers.get("authorization") == f"Bearer {expected}"


def _require_authorized(request: Request) -> None:
    if not _is_authorized(request):
        raise HTTPException(status_code=401, detail="unauthorized")


def _runtime_coordination_mode() -> str:
    # Modal runtime should default to modal-native orchestration.
    # Set RUNTIME_COORDINATION_MODE=legacy only for explicit local fallback testing.
    return os.getenv("RUNTIME_COORDINATION_MODE", "modal_native")


def _enqueue_turn_background(payload: dict[str, object]) -> None:
    async def _runner() -> None:
        try:
            await enqueue_turn(payload)
        except Exception as exc:
            session_id = str(payload.get("session_id") or "")
            turn_id_raw = payload.get("turn_id")
            turn_id = str(turn_id_raw) if turn_id_raw else None
            if session_id:
                message = f"Failed to enqueue turn: {exc}"
                await append_session_event(
                    session_id,
                    "sandbox.error",
                    {"message": message[:800]},
                    turn_id=turn_id,
                )
                if turn_id:
                    await append_session_event(
                        session_id,
                        "turn.completed",
                        {"status": "failed"},
                        turn_id=turn_id,
                    )

    asyncio.create_task(_runner())


def _read_file_from_workdir(workdir: Path, path: str, max_bytes: int) -> dict:
    raw = (path or "").replace("\\", "/").strip()
    if not raw:
        raise ValueError("invalid file path")

    # Accept common absolute sandbox paths and normalize to repo-relative.
    if raw.startswith("/workspace/magical/"):
        raw = raw[len("/workspace/magical/") :]
    elif raw.startswith("/"):
        raw = raw[1:]
    if raw.startswith("a/") or raw.startswith("b/"):
        raw = raw[2:]

    norm = os.path.normpath(raw)
    if not norm or norm in {".", "/"} or norm.startswith("../") or "/../" in norm:
        raise ValueError("invalid file path")

    resolved_base = workdir.resolve()
    resolved_target = (resolved_base / norm).resolve()
    if not str(resolved_target).startswith(str(resolved_base) + os.sep):
        raise ValueError("invalid file path")
    if not resolved_target.is_file():
        raise FileNotFoundError(norm)

    bounded = max(1024, min(int(max_bytes), 2_000_000))
    data = resolved_target.read_bytes()
    truncated = len(data) > bounded
    if truncated:
        data = data[:bounded]
    text = data.decode("utf-8", errors="replace")
    return {
        "path": norm,
        "content": text,
        "truncated": truncated,
        "size_bytes": len(data),
    }


@app.get("/health")
def health() -> dict[str, bool]:
    return {"ok": True}


@app.post("/start", response_model=SandboxStatus)
async def start_sandbox(payload: StartSandboxRequest, request: Request) -> SandboxStatus:
    _require_authorized(request)
    if _runtime_coordination_mode() == "modal_native":
        await ensure_session(
            session_id=payload.session_id,
            repo_id=payload.repo_id,
            branch=payload.branch,
            github_full_name=(payload.github_full_name or os.getenv("DEFAULT_GITHUB_FULL_NAME", "getmagical/magical")),
            actor_user_id="system",
        )
        return SandboxStatus(session_id=payload.session_id, status="ready", message="modal-native")

    async with _supervisors_lock:
        existing = _supervisors.get(payload.session_id)
        if existing is not None:
            if existing.status not in {"failed", "stopped"}:
                return SandboxStatus(session_id=payload.session_id, status=existing.status, message="already running")
            _supervisors.pop(payload.session_id, None)

        supervisor = SessionSupervisor(
            session_id=payload.session_id,
            repo_id=payload.repo_id,
            branch=payload.branch,
            github_full_name=payload.github_full_name,
            bootstrap_command=payload.bootstrap_command,
        )
        _supervisors[payload.session_id] = supervisor

    try:
        await supervisor.start()
    except Exception as exc:
        supervisor.mark_start_failure(f"failed to start session runtime: {exc}")
        raise HTTPException(status_code=500, detail=f"failed to start session runtime: {exc}") from exc

    return SandboxStatus(session_id=payload.session_id, status=supervisor.status)


@app.post("/turn", response_model=SandboxStatus)
async def start_turn(payload: TurnRequest, request: Request) -> SandboxStatus:
    _require_authorized(request)
    if _runtime_coordination_mode() == "modal_native":
        _enqueue_turn_background(
            {
                "session_id": payload.session_id,
                "turn_id": payload.turn_id,
                "input": payload.input,
                "model": payload.model,
                "reasoning_effort": payload.reasoning_effort,
                "actor_user_id": "system",
                "actor_email": "system@magical.local",
            },
        )
        return SandboxStatus(session_id=payload.session_id, status="running", message=f"turn:{payload.turn_id}")

    supervisor = _supervisors.get(payload.session_id)
    if supervisor is None:
        raise HTTPException(status_code=404, detail="session not found")

    try:
        await supervisor.start_turn(
            payload.turn_id,
            payload.input,
            model=payload.model,
            reasoning_effort=payload.reasoning_effort,
        )
    except BridgeError as exc:
        message = str(exc)
        if "already in progress" in message:
            raise HTTPException(status_code=409, detail=message) from exc
        raise HTTPException(status_code=500, detail=message) from exc

    return SandboxStatus(session_id=payload.session_id, status=supervisor.status, message=f"turn:{payload.turn_id}")


@app.post("/interrupt", response_model=SandboxStatus)
async def interrupt_turn(payload: InterruptRequest, request: Request) -> SandboxStatus:
    _require_authorized(request)
    if _runtime_coordination_mode() == "modal_native":
        await orchestrator_interrupt_turn(payload.session_id)
        return SandboxStatus(session_id=payload.session_id, status="interrupted")

    supervisor = _supervisors.get(payload.session_id)
    if supervisor is None:
        raise HTTPException(status_code=404, detail="session not found")

    await supervisor.interrupt_turn(payload.turn_id)
    return SandboxStatus(session_id=payload.session_id, status=supervisor.status)


@app.get("/events", response_model=EventsResponse)
async def get_events(
    request: Request,
    session_id: str = Query(...),
    after_seq: int = Query(0, ge=0),
    limit: int = Query(100, ge=1, le=500),
) -> EventsResponse:
    _require_authorized(request)
    if _runtime_coordination_mode() == "modal_native":
        events = await get_session_events(session_id=session_id, after_seq=after_seq, limit=limit)
        next_after_seq = events[-1].seq if events else None
        return EventsResponse(events=events, next_after_seq=next_after_seq)

    supervisor = _supervisors.get(session_id)
    if supervisor is None:
        raise HTTPException(status_code=404, detail="session not found")

    events = await supervisor.get_events(after_seq=after_seq, limit=limit)
    next_after_seq = events[-1].seq if events else None
    return EventsResponse(events=events, next_after_seq=next_after_seq)


@app.post("/stop", response_model=SandboxStatus)
async def stop_sandbox(payload: StopSandboxRequest, request: Request) -> SandboxStatus:
    _require_authorized(request)
    if _runtime_coordination_mode() == "modal_native":
        await clear_session_registry(payload.session_id)
        return SandboxStatus(session_id=payload.session_id, status="stopped")

    async with _supervisors_lock:
        supervisor = _supervisors.pop(payload.session_id, None)

    if supervisor is None:
        raise HTTPException(status_code=404, detail="session not found")

    await supervisor.stop()
    return SandboxStatus(session_id=payload.session_id, status="stopped")


@app.post("/orchestrator/session/ensure", response_model=SandboxStatus)
async def orchestrator_session_ensure(
    payload: OrchestratorSessionEnsureRequest,
    request: Request,
) -> SandboxStatus:
    _require_authorized(request)
    state = await ensure_session(
        session_id=payload.session_id,
        repo_id=payload.repo_id,
        branch=payload.branch,
        github_full_name=(payload.github_full_name or os.getenv("DEFAULT_GITHUB_FULL_NAME", "getmagical/magical")),
        actor_user_id=payload.actor_user_id,
    )
    return SandboxStatus(
        session_id=payload.session_id,
        status=str(state.get("status", "ready")),
        message="snapshot" if state.get("snapshot_id") else "cold",
    )


@app.post("/orchestrator/turn/enqueue", response_model=SandboxStatus)
async def orchestrator_turn_enqueue(
    payload: OrchestratorTurnEnqueueRequest,
    request: Request,
) -> SandboxStatus:
    _require_authorized(request)
    _enqueue_turn_background(payload.model_dump())
    return SandboxStatus(session_id=payload.session_id, status="running", message=f"turn:{payload.turn_id}")


@app.post("/orchestrator/turn/interrupt", response_model=SandboxStatus)
async def orchestrator_turn_interrupt(
    payload: OrchestratorTurnInterruptRequest,
    request: Request,
) -> SandboxStatus:
    _require_authorized(request)
    await orchestrator_interrupt_turn(payload.session_id)
    return SandboxStatus(session_id=payload.session_id, status="interrupted")


@app.get("/orchestrator/events", response_model=EventsResponse)
async def orchestrator_events(
    request: Request,
    session_id: str = Query(...),
    after_seq: int = Query(0, ge=0),
    limit: int = Query(100, ge=1, le=500),
) -> EventsResponse:
    _require_authorized(request)
    events = await get_session_events(session_id=session_id, after_seq=after_seq, limit=limit)
    next_after_seq = events[-1].seq if events else None
    return EventsResponse(events=events, next_after_seq=next_after_seq)


@app.post("/orchestrator/snapshot/refresh", response_model=SandboxStatus)
async def orchestrator_snapshot_refresh(
    payload: OrchestratorSnapshotRefreshRequest,
    request: Request,
) -> SandboxStatus:
    _require_authorized(request)
    await enqueue_snapshot_refresh(payload.model_dump())
    return SandboxStatus(session_id=payload.job_id, status="queued", message="snapshot")


@app.get("/orchestrator/snapshot/latest", response_model=SnapshotLatestResponse)
async def orchestrator_snapshot_latest(request: Request) -> SnapshotLatestResponse:
    _require_authorized(request)
    status = await get_snapshot_latest_status()
    return SnapshotLatestResponse(**status)


@app.get("/orchestrator/snapshot/jobs/{job_id}", response_model=SnapshotJobResponse)
async def orchestrator_snapshot_job(job_id: str, request: Request) -> SnapshotJobResponse:
    _require_authorized(request)
    status = await get_snapshot_job_status(job_id)
    if not status:
        raise HTTPException(status_code=404, detail="snapshot job not found")
    return SnapshotJobResponse(**status)


@app.get("/orchestrator/session/{session_id}", response_model=SandboxStatus)
async def orchestrator_session_status(session_id: str, request: Request) -> SandboxStatus:
    _require_authorized(request)
    state = await get_session_registry(session_id)
    if not state:
        raise HTTPException(status_code=404, detail="session not found")
    return SandboxStatus(session_id=session_id, status=str(state.get("status", "ready")))


@app.get("/orchestrator/session/file")
async def orchestrator_session_file(
    request: Request,
    session_id: str = Query(...),
    path: str = Query(...),
    max_bytes: int = Query(300_000, ge=1_024, le=2_000_000),
) -> dict:
    _require_authorized(request)
    try:
        return await read_session_file(
            session_id=session_id,
            path=path,
            max_bytes=max_bytes,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=f"file not found: {exc}") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        message = str(exc)
        if message == "session sandbox not found":
            raise HTTPException(status_code=404, detail=message) from exc
        raise HTTPException(status_code=500, detail=message) from exc


@app.get("/session/file")
async def session_file(
    request: Request,
    session_id: str = Query(...),
    path: str = Query(...),
    max_bytes: int = Query(300_000, ge=1_024, le=2_000_000),
) -> dict:
    _require_authorized(request)
    if _runtime_coordination_mode() == "modal_native":
        try:
            return await read_session_file(
                session_id=session_id,
                path=path,
                max_bytes=max_bytes,
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=f"file not found: {exc}") from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except RuntimeError as exc:
            message = str(exc)
            if message == "session sandbox not found":
                raise HTTPException(status_code=404, detail=message) from exc
            raise HTTPException(status_code=500, detail=message) from exc

    supervisor = _supervisors.get(session_id)
    if supervisor is None:
        raise HTTPException(status_code=404, detail="session not found")

    try:
        return _read_file_from_workdir(supervisor.workdir, path, max_bytes)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=f"file not found: {exc}") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
