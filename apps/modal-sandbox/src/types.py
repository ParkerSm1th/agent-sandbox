from pydantic import BaseModel


class StartSandboxRequest(BaseModel):
    session_id: str
    repo_id: str
    branch: str
    github_full_name: str | None = None
    bootstrap_command: str | None = None


class StopSandboxRequest(BaseModel):
    session_id: str


class SandboxStatus(BaseModel):
    session_id: str
    status: str
    message: str | None = None


class TurnRequest(BaseModel):
    session_id: str
    turn_id: str
    input: str
    model: str | None = None
    reasoning_effort: str | None = None


class InterruptRequest(BaseModel):
    session_id: str
    turn_id: str | None = None


class RuntimeEvent(BaseModel):
    seq: int
    ts: str
    turn_id: str | None = None
    type: str
    data: dict


class EventsResponse(BaseModel):
    events: list[RuntimeEvent]
    next_after_seq: int | None = None


class OrchestratorSessionEnsureRequest(BaseModel):
    session_id: str
    repo_id: str
    branch: str
    github_full_name: str | None = None
    bootstrap_command: str | None = None
    actor_user_id: str
    actor_email: str


class OrchestratorTurnEnqueueRequest(BaseModel):
    session_id: str
    turn_id: str
    input: str
    model: str | None = None
    reasoning_effort: str | None = None
    actor_user_id: str
    actor_email: str


class OrchestratorTurnInterruptRequest(BaseModel):
    session_id: str
    turn_id: str | None = None


class OrchestratorSnapshotRefreshRequest(BaseModel):
    job_id: str
    repo_id: str
    branch: str
    source: str
    requested_by_user_id: str | None = None


class SnapshotLatestResponse(BaseModel):
    snapshot_id: str | None = None
    status: str
    created_at: str | None = None
    source: str | None = None
    build_duration_ms: int | None = None
    commit_sha: str | None = None
    in_progress: bool = False
    job_id: str | None = None
    error_message: str | None = None
    started_at: str | None = None
    finished_at: str | None = None


class SnapshotJobResponse(BaseModel):
    job_id: str
    status: str
    source: str
    error_message: str | None = None
    started_at: str | None = None
    finished_at: str | None = None
    logs: list[dict] | None = None
