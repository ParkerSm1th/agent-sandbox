PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS sandbox_snapshots (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  branch TEXT NOT NULL,
  modal_snapshot_id TEXT NOT NULL,
  status TEXT NOT NULL,
  source TEXT NOT NULL,
  commit_sha TEXT,
  build_duration_ms INTEGER,
  error_message TEXT,
  created_by_user_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (repo_id) REFERENCES repos(id),
  FOREIGN KEY (created_by_user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS snapshot_jobs (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  branch TEXT NOT NULL,
  status TEXT NOT NULL,
  source TEXT NOT NULL,
  requested_by_user_id TEXT,
  started_at TEXT,
  finished_at TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (repo_id) REFERENCES repos(id),
  FOREIGN KEY (requested_by_user_id) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_sandbox_snapshots_repo_branch_created
  ON sandbox_snapshots(repo_id, branch, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_snapshot_jobs_status_created
  ON snapshot_jobs(status, created_at DESC);
