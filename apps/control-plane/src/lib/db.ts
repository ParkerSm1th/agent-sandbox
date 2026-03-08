import type { AuthenticatedUser, SessionRecord } from "../types";
import { generateThreadTitle } from "./thread-title";

export interface GoogleIdentity {
  sub: string;
  email: string;
  name: string;
  pictureUrl: string | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

let sessionsTitleColumnCache: boolean | null = null;

async function hasSessionsTitleColumn(db: D1Database): Promise<boolean> {
  if (sessionsTitleColumnCache !== null) {
    return sessionsTitleColumnCache;
  }

  try {
    const pragma = await db
      .prepare(`PRAGMA table_info(sessions)`)
      .all<{ name: string }>();
    sessionsTitleColumnCache = (pragma.results ?? []).some((row) => row.name === "title");
  } catch {
    sessionsTitleColumnCache = false;
  }

  return sessionsTitleColumnCache;
}

export async function upsertUserFromGoogle(db: D1Database, identity: GoogleIdentity): Promise<AuthenticatedUser> {
  const now = nowIso();

  await db
    .prepare(
      `INSERT INTO users (id, google_sub, email, name, picture_url, created_at, last_seen_at)
       VALUES (lower(hex(randomblob(16))), ?, ?, ?, ?, ?, ?)
       ON CONFLICT(google_sub) DO UPDATE SET
         email = excluded.email,
         name = excluded.name,
         picture_url = excluded.picture_url,
         last_seen_at = excluded.last_seen_at`,
    )
    .bind(identity.sub, identity.email, identity.name, identity.pictureUrl, now, now)
    .run();

  const row = await db
    .prepare(
      `SELECT id, email, name, picture_url AS pictureUrl, created_at AS createdAt, last_seen_at AS lastSeenAt
       FROM users
       WHERE google_sub = ?`,
    )
    .bind(identity.sub)
    .first<AuthenticatedUser>();

  if (!row) {
    throw new Error("Failed to upsert user");
  }

  return row;
}

export async function createAuthSession(db: D1Database, sessionId: string, userId: string, expiresAt: string): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO auth_sessions (id, user_id, expires_at, created_at, last_seen_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    )
    .bind(sessionId, userId, expiresAt, now, now)
    .run();
}

export async function getAuthSessionUser(
  db: D1Database,
  sessionId: string,
  userId: string,
): Promise<AuthenticatedUser | null> {
  const now = nowIso();
  const row = await db
    .prepare(
      `SELECT u.id, u.email, u.name, u.picture_url AS pictureUrl, u.created_at AS createdAt, u.last_seen_at AS lastSeenAt
       FROM auth_sessions s
       JOIN users u ON s.user_id = u.id
       WHERE s.id = ?
         AND s.user_id = ?
         AND s.revoked_at IS NULL
         AND s.expires_at > ?`,
    )
    .bind(sessionId, userId, now)
    .first<AuthenticatedUser>();

  if (row) {
    await db
      .prepare(`UPDATE auth_sessions SET last_seen_at = ? WHERE id = ?`)
      .bind(now, sessionId)
      .run();
    await db
      .prepare(`UPDATE users SET last_seen_at = ? WHERE id = ?`)
      .bind(now, userId)
      .run();
  }

  return row ?? null;
}

export async function revokeAuthSession(db: D1Database, sessionId: string): Promise<void> {
  await db
    .prepare(`UPDATE auth_sessions SET revoked_at = ? WHERE id = ?`)
    .bind(nowIso(), sessionId)
    .run();
}

export async function createSessionRecord(
  db: D1Database,
  sessionId: string,
  repoId: string,
  createdByUserId: string,
): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO sessions (session_id, repo_id, status, sandbox_id, created_at, updated_at, last_activity_at, created_by_user_id, last_actor_user_id)
       VALUES (?, ?, 'ready', NULL, ?, ?, ?, ?, ?)`,
    )
    .bind(sessionId, repoId, now, now, now, createdByUserId, createdByUserId)
    .run();
}

export async function listSessions(
  db: D1Database,
  userId: string,
  scope: "all" | "mine",
  status: string | undefined,
  cursor: string | undefined,
  limit = 50,
): Promise<{ sessions: SessionRecord[]; nextCursor: string | null }> {
  const includeTitle = await hasSessionsTitleColumn(db);
  const conditions: string[] = [];
  const params: Array<string | number> = [];

  if (scope === "mine") {
    conditions.push("s.created_by_user_id = ?");
    params.push(userId);
  }

  if (status) {
    conditions.push("s.status = ?");
    params.push(status);
  }

  if (cursor) {
    conditions.push("s.updated_at < ?");
    params.push(cursor);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const rows = await db
    .prepare(
      `SELECT
         s.session_id AS sessionId,
         ${includeTitle ? "s.title" : "NULL"} AS title,
         s.repo_id AS repoId,
         s.status AS status,
         s.created_at AS createdAt,
         s.updated_at AS updatedAt,
         s.created_by_user_id AS createdByUserId,
         creator.email AS createdByEmail,
         s.last_actor_user_id AS lastActorUserId,
         actor.email AS lastActorEmail
       FROM sessions s
       JOIN users creator ON creator.id = s.created_by_user_id
       LEFT JOIN users actor ON actor.id = s.last_actor_user_id
       ${whereClause}
       ORDER BY s.updated_at DESC
       LIMIT ?`,
    )
    .bind(...params, limit + 1)
    .all<SessionRecord>();

  const data = rows.results ?? [];
  const hasMore = data.length > limit;
  const sessions = hasMore ? data.slice(0, limit) : data;
  const nextCursor = hasMore ? sessions[sessions.length - 1]?.updatedAt ?? null : null;

  return { sessions, nextCursor };
}

export async function getSessionById(db: D1Database, sessionId: string): Promise<SessionRecord | null> {
  const includeTitle = await hasSessionsTitleColumn(db);
  const row = await db
    .prepare(
      `SELECT
         s.session_id AS sessionId,
         ${includeTitle ? "s.title" : "NULL"} AS title,
         s.repo_id AS repoId,
         s.status AS status,
         s.created_at AS createdAt,
         s.updated_at AS updatedAt,
         s.created_by_user_id AS createdByUserId,
         creator.email AS createdByEmail,
         s.last_actor_user_id AS lastActorUserId,
         actor.email AS lastActorEmail
       FROM sessions s
       JOIN users creator ON creator.id = s.created_by_user_id
       LEFT JOIN users actor ON actor.id = s.last_actor_user_id
       WHERE s.session_id = ?`,
    )
    .bind(sessionId)
    .first<SessionRecord>();

  return row ?? null;
}

export async function updateSessionStatusAndActor(
  db: D1Database,
  sessionId: string,
  status: string,
  actorUserId: string,
): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      `UPDATE sessions
       SET status = ?,
           updated_at = ?,
           last_activity_at = ?,
           last_actor_user_id = ?
       WHERE session_id = ?`,
    )
    .bind(status, now, now, actorUserId, sessionId)
    .run();
}

export async function setSessionTitleIfMissing(
  db: D1Database,
  sessionId: string,
  input: string,
): Promise<void> {
  if (!(await hasSessionsTitleColumn(db))) {
    return;
  }

  const title = generateThreadTitle(input);
  if (!title) {
    return;
  }

  await db
    .prepare(
      `UPDATE sessions
       SET title = ?
       WHERE session_id = ?
         AND (title IS NULL OR trim(title) = '')`,
    )
    .bind(title, sessionId)
    .run();
}

export async function insertAudit(
  db: D1Database,
  sessionId: string,
  actorUserId: string,
  actorEmail: string,
  action: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO session_audit (id, session_id, actor_user_id, actor_email, action, metadata_json, created_at)
       VALUES (lower(hex(randomblob(16))), ?, ?, ?, ?, ?, ?)`,
    )
    .bind(sessionId, actorUserId, actorEmail, action, JSON.stringify(metadata), nowIso())
    .run();
}

export async function listRepos(db: D1Database): Promise<Array<{ id: string; githubFullName: string; defaultBranch: string }>> {
  const rows = await db
    .prepare(`SELECT id, github_full_name AS githubFullName, default_branch AS defaultBranch FROM repos WHERE active = 1 ORDER BY github_full_name ASC`)
    .all<{ id: string; githubFullName: string; defaultBranch: string }>();
  return rows.results ?? [];
}

export async function getRepoById(
  db: D1Database,
  repoId: string,
): Promise<{ id: string; githubFullName: string; defaultBranch: string } | null> {
  const row = await db
    .prepare(
      `SELECT id, github_full_name AS githubFullName, default_branch AS defaultBranch
       FROM repos
       WHERE id = ? AND active = 1`,
    )
    .bind(repoId)
    .first<{ id: string; githubFullName: string; defaultBranch: string }>();
  return row ?? null;
}

export async function repoExists(db: D1Database, repoId: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT id FROM repos WHERE id = ? AND active = 1`)
    .bind(repoId)
    .first<{ id: string }>();
  return Boolean(row?.id);
}

export async function upsertRepo(
  db: D1Database,
  repoId: string,
  githubFullName: string,
  defaultBranch: string,
): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO repos (id, github_full_name, installation_id, default_branch, active, created_at, updated_at)
       VALUES (?, ?, NULL, ?, 1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         github_full_name = excluded.github_full_name,
         default_branch = excluded.default_branch,
         active = 1,
         updated_at = excluded.updated_at`,
    )
    .bind(repoId, githubFullName, defaultBranch, now, now)
    .run();
}

export async function upsertRepoSecret(
  db: D1Database,
  repoId: string,
  keyName: string,
  ciphertextB64: string,
  ivB64: string,
  keyVersion: string,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO repo_secrets (repo_id, key_name, ciphertext_b64, iv_b64, key_version, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo_id, key_name) DO UPDATE SET
         ciphertext_b64 = excluded.ciphertext_b64,
         iv_b64 = excluded.iv_b64,
         key_version = excluded.key_version,
         updated_at = excluded.updated_at`,
    )
    .bind(repoId, keyName, ciphertextB64, ivB64, keyVersion, nowIso())
    .run();
}

export interface SnapshotRecord {
  id: string;
  repoId: string;
  branch: string;
  modalSnapshotId: string;
  status: "building" | "ready" | "failed" | "superseded";
  source: "cron" | "manual" | "fallback";
  commitSha: string | null;
  buildDurationMs: number | null;
  errorMessage: string | null;
  createdByUserId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SnapshotJobRecord {
  id: string;
  repoId: string;
  branch: string;
  status: "queued" | "running" | "completed" | "failed";
  source: "cron" | "manual";
  requestedByUserId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export async function createSnapshotJob(
  db: D1Database,
  input: {
    id: string;
    repoId: string;
    branch: string;
    source: "cron" | "manual";
    requestedByUserId: string | null;
  },
): Promise<SnapshotJobRecord> {
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO snapshot_jobs (
         id, repo_id, branch, status, source, requested_by_user_id,
         started_at, finished_at, error_message, created_at, updated_at
       ) VALUES (?, ?, ?, 'queued', ?, ?, NULL, NULL, NULL, ?, ?)`,
    )
    .bind(input.id, input.repoId, input.branch, input.source, input.requestedByUserId, now, now)
    .run();

  const row = await getSnapshotJobById(db, input.id);
  if (!row) {
    throw new Error("Failed to create snapshot job.");
  }
  return row;
}

export async function getSnapshotJobById(db: D1Database, jobId: string): Promise<SnapshotJobRecord | null> {
  const row = await db
    .prepare(
      `SELECT
         id,
         repo_id AS repoId,
         branch,
         status,
         source,
         requested_by_user_id AS requestedByUserId,
         started_at AS startedAt,
         finished_at AS finishedAt,
         error_message AS errorMessage,
         created_at AS createdAt,
         updated_at AS updatedAt
       FROM snapshot_jobs
       WHERE id = ?`,
    )
    .bind(jobId)
    .first<SnapshotJobRecord>();
  return row ?? null;
}

export async function getInProgressSnapshotJob(
  db: D1Database,
  repoId: string,
  branch: string,
): Promise<SnapshotJobRecord | null> {
  const row = await db
    .prepare(
      `SELECT
         id,
         repo_id AS repoId,
         branch,
         status,
         source,
         requested_by_user_id AS requestedByUserId,
         started_at AS startedAt,
         finished_at AS finishedAt,
         error_message AS errorMessage,
         created_at AS createdAt,
         updated_at AS updatedAt
       FROM snapshot_jobs
       WHERE repo_id = ?
         AND branch = ?
         AND status IN ('queued', 'running')
       ORDER BY created_at DESC
       LIMIT 1`,
    )
    .bind(repoId, branch)
    .first<SnapshotJobRecord>();
  return row ?? null;
}

export async function getLatestSnapshotJob(
  db: D1Database,
  repoId: string,
  branch: string,
): Promise<SnapshotJobRecord | null> {
  const row = await db
    .prepare(
      `SELECT
         id,
         repo_id AS repoId,
         branch,
         status,
         source,
         requested_by_user_id AS requestedByUserId,
         started_at AS startedAt,
         finished_at AS finishedAt,
         error_message AS errorMessage,
         created_at AS createdAt,
         updated_at AS updatedAt
       FROM snapshot_jobs
       WHERE repo_id = ?
         AND branch = ?
       ORDER BY created_at DESC
       LIMIT 1`,
    )
    .bind(repoId, branch)
    .first<SnapshotJobRecord>();
  return row ?? null;
}

export async function markSnapshotJobRunning(db: D1Database, jobId: string): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      `UPDATE snapshot_jobs
       SET status = 'running',
           started_at = COALESCE(started_at, ?),
           updated_at = ?
       WHERE id = ?`,
    )
    .bind(now, now, jobId)
    .run();
}

export async function markSnapshotJobCompleted(db: D1Database, jobId: string): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      `UPDATE snapshot_jobs
       SET status = 'completed',
           finished_at = ?,
           updated_at = ?
       WHERE id = ?`,
    )
    .bind(now, now, jobId)
    .run();
}

export async function markSnapshotJobFailed(db: D1Database, jobId: string, errorMessage: string): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      `UPDATE snapshot_jobs
       SET status = 'failed',
           finished_at = ?,
           error_message = ?,
           updated_at = ?
       WHERE id = ?`,
    )
    .bind(now, errorMessage, now, jobId)
    .run();
}

export async function getLatestSnapshot(
  db: D1Database,
  repoId: string,
  branch: string,
): Promise<SnapshotRecord | null> {
  const row = await db
    .prepare(
      `SELECT
         id,
         repo_id AS repoId,
         branch,
         modal_snapshot_id AS modalSnapshotId,
         status,
         source,
         commit_sha AS commitSha,
         build_duration_ms AS buildDurationMs,
         error_message AS errorMessage,
         created_by_user_id AS createdByUserId,
         created_at AS createdAt,
         updated_at AS updatedAt
       FROM sandbox_snapshots
       WHERE repo_id = ?
         AND branch = ?
       ORDER BY created_at DESC
       LIMIT 1`,
    )
    .bind(repoId, branch)
    .first<SnapshotRecord>();
  return row ?? null;
}

export async function createSnapshotReady(
  db: D1Database,
  input: {
    id: string;
    repoId: string;
    branch: string;
    modalSnapshotId: string;
    source: "cron" | "manual" | "fallback";
    commitSha: string | null;
    buildDurationMs: number | null;
    createdByUserId: string | null;
  },
): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      `UPDATE sandbox_snapshots
       SET status = 'superseded',
           updated_at = ?
       WHERE repo_id = ?
         AND branch = ?
         AND status = 'ready'`,
    )
    .bind(now, input.repoId, input.branch)
    .run();

  await db
    .prepare(
      `INSERT INTO sandbox_snapshots (
         id, repo_id, branch, modal_snapshot_id, status, source,
         commit_sha, build_duration_ms, error_message, created_by_user_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'ready', ?, ?, ?, NULL, ?, ?, ?)`,
    )
    .bind(
      input.id,
      input.repoId,
      input.branch,
      input.modalSnapshotId,
      input.source,
      input.commitSha,
      input.buildDurationMs,
      input.createdByUserId,
      now,
      now,
    )
    .run();
}

export async function createSnapshotFailure(
  db: D1Database,
  input: {
    id: string;
    repoId: string;
    branch: string;
    source: "cron" | "manual" | "fallback";
    errorMessage: string;
    createdByUserId: string | null;
  },
): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO sandbox_snapshots (
         id, repo_id, branch, modal_snapshot_id, status, source,
         commit_sha, build_duration_ms, error_message, created_by_user_id, created_at, updated_at
       ) VALUES (?, ?, ?, '', 'failed', ?, NULL, NULL, ?, ?, ?, ?)`,
    )
    .bind(
      input.id,
      input.repoId,
      input.branch,
      input.source,
      input.errorMessage,
      input.createdByUserId,
      now,
      now,
    )
    .run();
}
