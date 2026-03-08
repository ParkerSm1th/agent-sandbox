"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Loader2, RefreshCw } from "lucide-react";
import { Button } from "./ui/button";
import { Badge } from "./ui/badge";
import { Separator } from "./ui/separator";

type Snapshot = {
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
};

type SnapshotJob = {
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
};

function readCsrfToken(): string | null {
  if (typeof document === "undefined") {
    return null;
  }
  const cookie = document.cookie || "";
  for (const part of cookie.split(";")) {
    const [rawKey, ...rest] = part.trim().split("=");
    if (rawKey === "csrf_token") {
      return decodeURIComponent(rest.join("=") || "");
    }
  }
  return null;
}

async function parseResponse(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function formatDate(input: string | null | undefined): string {
  if (!input) return "—";
  const parsed = new Date(input);
  if (Number.isNaN(parsed.getTime())) return input;
  return parsed.toLocaleString();
}

function formatDuration(ms: number | null | undefined): string {
  if (!ms || ms <= 0) return "—";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

export default function SettingsPageView() {
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [job, setJob] = useState<SnapshotJob | null>(null);
  const [latestJob, setLatestJob] = useState<SnapshotJob | null>(null);
  const [ageSeconds, setAgeSeconds] = useState<number | null>(null);
  const loadingSnapshotRef = useRef(false);

  const loadStatus = useCallback(async () => {
    if (loadingSnapshotRef.current) {
      return;
    }
    loadingSnapshotRef.current = true;
    try {
      const response = await fetch("/api/v1/runtime/snapshots", {
        credentials: "include",
        cache: "no-store",
      });
      const payload = (await parseResponse(response)) as {
        snapshot?: Snapshot | null;
        inProgressJob?: SnapshotJob | null;
        latestJob?: SnapshotJob | null;
        ageSeconds?: number | null;
        error?: { message?: string };
        message?: string;
      };
      if (!response.ok) {
        throw new Error(
          payload?.error?.message || payload?.message || "Failed to load snapshot status.",
        );
      }
      setSnapshot(payload.snapshot || null);
      setJob(payload.inProgressJob || null);
      setLatestJob(payload.latestJob || null);
      setAgeSeconds(typeof payload.ageSeconds === "number" ? payload.ageSeconds : null);
    } finally {
      loadingSnapshotRef.current = false;
    }
  }, []);

  const triggerRefresh = useCallback(async () => {
    setRefreshing(true);
    setError("");
    try {
      const csrf = readCsrfToken();
      const response = await fetch("/api/v1/runtime/snapshots/refresh", {
        method: "POST",
        credentials: "include",
        headers: csrf ? { "x-csrf-token": csrf, "content-type": "application/json" } : { "content-type": "application/json" },
        body: "{}",
      });
      const payload = (await parseResponse(response)) as {
        job?: SnapshotJob;
        error?: { message?: string };
        message?: string;
      };
      if (!response.ok) {
        throw new Error(payload?.error?.message || payload?.message || "Failed to queue snapshot refresh.");
      }
      setJob(payload.job || null);
      await loadStatus();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to queue snapshot refresh.");
    } finally {
      setRefreshing(false);
    }
  }, [loadStatus]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    loadStatus()
      .catch((cause) => {
        if (cancelled) return;
        setError(cause instanceof Error ? cause.message : "Failed to load snapshot status.");
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [loadStatus]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      void loadStatus().catch(() => {
        // keep existing UI state on poll failure
      });
    }, 4000);
    return () => window.clearInterval(timer);
  }, [loadStatus]);

  const displayJob = job || latestJob;

  const statusTone = useMemo(() => {
    const target = displayJob?.status || snapshot?.status || "unknown";
    if (target === "running" || target === "queued" || target === "building") return "bg-amber-500/15 text-amber-300 border-amber-500/40";
    if (target === "completed" || target === "ready") return "bg-emerald-500/15 text-emerald-300 border-emerald-500/40";
    if (target === "failed") return "bg-rose-500/15 text-rose-300 border-rose-500/40";
    return "bg-zinc-500/15 text-zinc-300 border-zinc-500/40";
  }, [displayJob?.status, snapshot?.status]);

  return (
    <div className="min-h-screen bg-[#0d0f12] text-zinc-100">
      <div className="mx-auto max-w-4xl px-6 py-8">
        <div className="mb-6 flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
            <p className="mt-1 text-sm text-zinc-400">Snapshot controls for Modal-native warm starts.</p>
          </div>
          <Link href="/">
            <Button variant="secondary" size="sm">
              Back to threads
            </Button>
          </Link>
        </div>

        <div className="rounded-xl border border-zinc-800 bg-[#121419] p-5">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold">Filesystem snapshot</h2>
              <p className="mt-1 text-sm text-zinc-400">Repo `getmagical/magical` on `develop` refreshes every 30 minutes.</p>
            </div>
            <div className="flex items-center gap-2">
                  <Badge className={statusTone}>{displayJob?.status || snapshot?.status || "unknown"}</Badge>
              <Button size="sm" onClick={() => void triggerRefresh()} disabled={refreshing}>
                {refreshing ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
                Create snapshot now
              </Button>
            </div>
          </div>

          <Separator className="my-4 bg-zinc-800" />

          {loading ? (
            <div className="text-sm text-zinc-400">Loading snapshot status...</div>
          ) : (
            <div className="grid grid-cols-1 gap-4 text-sm md:grid-cols-2">
              <div>
                <div className="text-zinc-400">Latest snapshot ID</div>
                <div className="mt-1 font-mono text-xs break-all">{snapshot?.modalSnapshotId || "—"}</div>
              </div>
              <div>
                <div className="text-zinc-400">Commit SHA</div>
                <div className="mt-1 font-mono text-xs">{snapshot?.commitSha || "—"}</div>
              </div>
              <div>
                <div className="text-zinc-400">Created at</div>
                <div className="mt-1">{formatDate(snapshot?.createdAt)}</div>
              </div>
              <div>
                <div className="text-zinc-400">Build duration</div>
                <div className="mt-1">{formatDuration(snapshot?.buildDurationMs)}</div>
              </div>
              <div>
                <div className="text-zinc-400">Source</div>
                <div className="mt-1">{snapshot?.source || "—"}</div>
              </div>
              <div>
                <div className="text-zinc-400">Snapshot age</div>
                <div className="mt-1">{ageSeconds === null ? "—" : `${ageSeconds}s`}</div>
              </div>
            </div>
          )}

          {displayJob ? (
            <>
              <Separator className="my-4 bg-zinc-800" />
              <div className="text-sm">
                <div className="text-zinc-400">{job ? "Current job" : "Latest job"}</div>
                <div className="mt-1 font-mono text-xs">{displayJob.id}</div>
                <div className="mt-2 text-zinc-300">
                  Status: <span className="font-medium">{displayJob.status}</span>
                </div>
                {displayJob.errorMessage ? <div className="mt-2 text-rose-300">{displayJob.errorMessage}</div> : null}
                <div className="mt-2 text-zinc-400">
                  Started: {formatDate(displayJob.startedAt)} | Finished: {formatDate(displayJob.finishedAt)}
                </div>
              </div>
            </>
          ) : null}

          {error ? <div className="mt-4 rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-sm text-rose-300">{error}</div> : null}
        </div>
      </div>
    </div>
  );
}
