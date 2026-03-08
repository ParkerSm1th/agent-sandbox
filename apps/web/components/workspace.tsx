"use client";

import { PatchDiff } from "@pierre/diffs/react";
import {
  type AuthUser,
  type SnapshotStatusResponse,
  type SessionEventEnvelope,
  type SessionSummary,
} from "@magical/contracts";
import {
  ArrowUp,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  FileCode2,
  Folder,
  GitBranch,
  Lock,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Search,
  Settings,
  Square,
  SquareTerminal,
  Wrench,
  X,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { Button } from "./ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui/collapsible";
import { Separator } from "./ui/separator";
import { cn } from "../lib/utils";

type RuntimeInfo = {
  executionMode?: string;
  sandboxConfigured?: boolean;
  codexExecution?: string;
  coordinationMode?: "legacy" | "modal_native";
};

type SnapshotInfo = SnapshotStatusResponse["snapshot"];
type SnapshotJobInfo = SnapshotStatusResponse["inProgressJob"];

type ToolStatus = "running" | "completed" | "failed" | "interrupted" | "pending";

type TimelineEntry =
  | {
      kind: "user";
      id: string;
      text: string;
      pending?: boolean;
      actorEmail?: string;
      turnId?: string;
    }
  | {
      kind: "assistant";
      id: string;
      text: string;
      actorEmail?: string;
      turnId?: string;
    }
  | {
      kind: "tool";
      id: string;
      itemId: string;
      itemType: string;
      title: string;
      detail: string;
      output: string;
      status: ToolStatus;
      filePath?: string;
      actorEmail?: string;
      turnId?: string;
    }
  | {
      kind: "system";
      id: string;
      text: string;
      level?: "normal" | "error";
      actorEmail?: string;
      turnId?: string;
    };

type UserEntry = Extract<TimelineEntry, { kind: "user" }>;
type AssistantEntry = Extract<TimelineEntry, { kind: "assistant" }>;
type ToolEntry = Extract<TimelineEntry, { kind: "tool" }>;
type SystemEntry = Extract<TimelineEntry, { kind: "system" }>;
type ActivityEntry = AssistantEntry | ToolEntry | SystemEntry;

type TurnGroup = {
  id: string;
  turnId: string | null;
  userEntry: UserEntry | null;
  activityEntries: ActivityEntry[];
  durationMs: number | null;
  isActive: boolean;
};

type ReviewedFile = {
  key: string;
  path: string;
  additions: number;
  deletions: number;
  diff: string;
  updatedAt: number;
};

type PendingInput = {
  id: string;
  text: string;
  turnId?: string;
};

type ReviewDiffMode = "split" | "unified";

const CONTROL_PLANE_BASE_URL =
  process.env.NEXT_PUBLIC_CONTROL_PLANE_BASE_URL || "http://localhost:8787";
const DEFAULT_REPO_ID = "magical";
const DEFAULT_REPO_FULL_NAME = "getmagical/magical";
const SESSION_BOOTSTRAP_STORAGE_PREFIX = "magical:session-bootstrap:";
const MODEL_OPTIONS = ["gpt-5.3-codex", "gpt-5.2", "gpt-5.1"];
const REVIEW_PANEL_MIN_WIDTH = 360;
const REVIEW_PANEL_MAX_WIDTH = 980;
const THINKING_OPTIONS: Array<{ value: "low" | "medium" | "high" | "extra_high"; label: string }> = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "extra_high", label: "Extra High" },
];

function toWsStreamUrl(sessionId: string): string {
  const target = new URL(CONTROL_PLANE_BASE_URL);
  target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
  target.pathname = `/api/v1/sessions/${encodeURIComponent(sessionId)}/stream`;
  target.search = "";
  return target.toString();
}

type SessionBootstrapState = {
  prompt: string;
  phase: string;
  createdAt: number;
};

function readSessionBootstrap(sessionId: string): SessionBootstrapState | null {
  if (typeof window === "undefined") {
    return null;
  }
  const raw = window.sessionStorage.getItem(`${SESSION_BOOTSTRAP_STORAGE_PREFIX}${sessionId}`);
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as SessionBootstrapState;
    if (
      parsed &&
      typeof parsed.prompt === "string" &&
      typeof parsed.phase === "string" &&
      typeof parsed.createdAt === "number"
    ) {
      return parsed;
    }
  } catch {
    // ignore malformed bootstrap state
  }
  return null;
}

function writeSessionBootstrap(sessionId: string, state: SessionBootstrapState): void {
  if (typeof window === "undefined") {
    return;
  }
  window.sessionStorage.setItem(`${SESSION_BOOTSTRAP_STORAGE_PREFIX}${sessionId}`, JSON.stringify(state));
}

function clearSessionBootstrap(sessionId: string): void {
  if (typeof window === "undefined") {
    return;
  }
  window.sessionStorage.removeItem(`${SESSION_BOOTSTRAP_STORAGE_PREFIX}${sessionId}`);
}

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

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

async function parseResponseJson(response: Response): Promise<unknown> {
  if (response.status === 204) {
    return null;
  }
  const text = await response.text();
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function stringifyError(errorPayload: unknown): string {
  if (typeof errorPayload === "string") {
    return errorPayload;
  }
  if (errorPayload && typeof errorPayload === "object") {
    const maybeError = (errorPayload as { error?: unknown }).error;
    if (maybeError && typeof maybeError === "object") {
      const message = (maybeError as { message?: unknown }).message;
      if (typeof message === "string" && message.trim()) {
        return message;
      }
    }
    const detail = (errorPayload as { detail?: unknown }).detail;
    if (typeof detail === "string" && detail.trim()) {
      return detail;
    }
    const message = (errorPayload as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) {
      return message;
    }
  }
  return "Request failed.";
}

function toSessionPath(sessionId: string | null): string {
  return sessionId ? `/sessions/${encodeURIComponent(sessionId)}` : "/";
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function sessionTitle(session: Pick<SessionSummary, "sessionId" | "title">): string {
  const title = (session.title || "").trim();
  if (title) {
    return title;
  }
  return session.sessionId.slice(0, 8);
}

function normalizeItemType(itemType: string): string {
  const mapping: Record<string, string> = {
    command_execution: "commandExecution",
    file_change: "fileChange",
    agent_message: "agentMessage",
    mcp_tool_call: "mcpToolCall",
    web_search: "webSearch",
    plan_update: "plan",
  };
  return mapping[itemType] || itemType;
}

function toolTitle(itemType: string, detail: Record<string, unknown>): string {
  if (detail.title && typeof detail.title === "string") {
    return detail.title;
  }
  if (itemType === "commandExecution") return "Ran command";
  if (itemType === "fileChange") {
    const fp = typeof detail.filePath === "string" ? detail.filePath : typeof detail.fileName === "string" ? detail.fileName : "";
    if (fp) {
      const name = fp.split("/").pop() || fp;
      return `Edited ${name}`;
    }
    return "Updated files";
  }
  if (itemType === "mcpToolCall") return "Called tool";
  if (itemType === "webSearch") return "Web search";
  if (itemType === "reasoning") return "Reasoning";
  if (itemType === "plan") return "Updated plan";
  return itemType;
}

function toolDetail(itemType: string, data: Record<string, unknown>): string {
  if (itemType === "commandExecution" && typeof data.command === "string") {
    return data.command;
  }
  if (itemType === "mcpToolCall") {
    const server = typeof data.server === "string" ? data.server : "";
    const tool = typeof data.tool === "string" ? data.tool : "";
    if (server && tool) return `${server}/${tool}`;
    if (tool) return tool;
  }
  if (itemType === "webSearch" && typeof data.query === "string") {
    return data.query;
  }
  if (typeof data.text === "string") {
    return data.text;
  }
  if (typeof data.changeCount === "number") {
    return `${data.changeCount} files changed`;
  }
  return "";
}

function toolIcon(itemType: string): ReactElement {
  if (itemType === "reasoning" || itemType === "plan") {
    return <Brain className="h-3.5 w-3.5" />;
  }
  if (itemType === "commandExecution") {
    return <SquareTerminal className="h-3.5 w-3.5" />;
  }
  if (itemType === "fileChange" || itemType === "diff") {
    return <FileCode2 className="h-3.5 w-3.5" />;
  }
  if (itemType === "webSearch") {
    return <Search className="h-3.5 w-3.5" />;
  }
  return <Wrench className="h-3.5 w-3.5" />;
}

function parseDiffCounts(text: string): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const line of text.split("\n")) {
    if (/^\+[^+]/.test(line) || /^\+$/.test(line)) add += 1;
    if (/^-[^-]/.test(line) || /^-$/.test(line)) del += 1;
  }
  return { add, del };
}

function firstLine(text: string): string {
  const line = text.split("\n").map((part) => part.trim()).find(Boolean) || "";
  return line.length > 220 ? `${line.slice(0, 220)}...` : line;
}

function fileNameFromPath(path: string): string {
  const trimmed = stripWorkspacePrefix(path);
  if (!trimmed) return "files";
  const normalized = trimmed.replace(/^\.\/+/, "");
  const part = normalized.split("/").pop();
  return part && part.length > 0 ? part : normalized;
}

function stripWorkspacePrefix(path: string): string {
  const value = path.trim();
  if (!value) return "";
  return value
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/^workspace\/magical\/?/, "")
    .replace(/^workspace\/?/, "");
}

function normalizeDiffPathCandidate(path: string): string {
  const value = path.trim();
  if (!value) return "";
  const normalized = value
    .replace(/^\.\/+/, "")
    .replace(/^a\//, "")
    .replace(/^b\//, "");
  const strippedWorkspacePrefix = stripWorkspacePrefix(normalized);
  return strippedWorkspacePrefix || normalized;
}

function extractPathFromDiff(diff: string): string {
  if (!diff.trim()) return "";
  const lines = diff.split("\n");
  for (const line of lines) {
    const match = line.match(/^\+\+\+\s+(?:[ab]\/)?(.+)$/);
    if (!match) continue;
    const candidate = match[1].trim();
    if (!candidate || candidate === "/dev/null") continue;
    return normalizeDiffPathCandidate(candidate);
  }
  for (const line of lines) {
    const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (!match) continue;
    const candidate = match[2].trim() || match[1].trim();
    if (!candidate) continue;
    return normalizeDiffPathCandidate(candidate);
  }
  return "";
}

function removeFirstMatch(items: string[], value: string): string[] {
  const next = [...items];
  const index = next.findIndex((entry) => entry.trim() === value.trim());
  if (index >= 0) {
    next.splice(index, 1);
  }
  return next;
}

function removeFirstPendingMatch(items: PendingInput[], value: string): PendingInput[] {
  const next = [...items];
  const index = next.findIndex((entry) => entry.text.trim() === value.trim());
  if (index >= 0) {
    next.splice(index, 1);
  }
  return next;
}

function timeAgo(dateStr: string | undefined): string {
  if (!dateStr) return "";
  const now = Date.now();
  const then = new Date(dateStr).getTime();
  const diff = Math.max(0, now - then);
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d`;
  const weeks = Math.floor(days / 7);
  return `${weeks}w`;
}

function formatDuration(ms: number): string {
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function sortSessions(items: SessionSummary[]): SessionSummary[] {
  return [...items].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
}

function MarkdownMessage({ content }: { content: string }): ReactElement {
  return (
    <div className="max-w-[min(920px,100%)] text-[13.5px] leading-relaxed text-zinc-100">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          p: ({ children }) => <p className="mb-3 last:mb-0">{children}</p>,
          h1: ({ children }) => <h1 className="mb-3 mt-4 text-xl font-semibold tracking-tight first:mt-0">{children}</h1>,
          h2: ({ children }) => <h2 className="mb-2 mt-4 text-lg font-semibold tracking-tight first:mt-0">{children}</h2>,
          h3: ({ children }) => <h3 className="mb-2 mt-3 text-base font-semibold tracking-tight first:mt-0">{children}</h3>,
          ul: ({ children }) => <ul className="mb-3 list-disc space-y-1 pl-5 last:mb-0">{children}</ul>,
          ol: ({ children }) => <ol className="mb-3 list-decimal space-y-1 pl-5 last:mb-0">{children}</ol>,
          li: ({ children }) => <li>{children}</li>,
          blockquote: ({ children }) => (
            <blockquote className="mb-3 border-l-2 border-zinc-700 pl-3 text-zinc-300 last:mb-0">{children}</blockquote>
          ),
          a: ({ href, children }) => (
            <a
              href={href}
              target="_blank"
              rel="noreferrer"
              className="text-blue-300 underline decoration-blue-500/60 underline-offset-2 hover:text-blue-200"
            >
              {children}
            </a>
          ),
          pre: ({ children }) => (
            <pre className="mb-3 overflow-x-auto rounded-md border border-zinc-800 bg-zinc-950/80 p-3 font-mono text-[12px] leading-5 text-zinc-200 last:mb-0">
              {children}
            </pre>
          ),
          code: ({ className, children }) => {
            const text = String(children ?? "");
            const isBlock = Boolean(className) || text.includes("\n");
            if (isBlock) {
              return <code className={className}>{children}</code>;
            }
            return (
              <code className="rounded bg-zinc-800/80 px-1 py-0.5 font-mono text-[12px] text-zinc-100">
                {children}
              </code>
            );
          },
          hr: () => <hr className="my-4 border-zinc-800" />,
          table: ({ children }) => (
            <div className="mb-3 overflow-x-auto rounded-md border border-zinc-800 last:mb-0">
              <table className="w-full border-collapse text-left text-[12px]">{children}</table>
            </div>
          ),
          thead: ({ children }) => <thead className="bg-zinc-900/70 text-zinc-300">{children}</thead>,
          th: ({ children }) => <th className="border-b border-zinc-800 px-2 py-1.5 font-medium">{children}</th>,
          td: ({ children }) => <td className="border-b border-zinc-800 px-2 py-1.5 text-zinc-200">{children}</td>,
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}

function formatAbsoluteDate(dateStr: string | null | undefined): string {
  if (!dateStr) return "—";
  const parsed = new Date(dateStr);
  if (Number.isNaN(parsed.getTime())) return dateStr;
  return parsed.toLocaleString();
}

function formatAgeFromSeconds(seconds: number | null | undefined): string {
  if (typeof seconds !== "number" || seconds < 0) return "—";
  if (seconds < 60) return `${seconds}s ago`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

function sessionGitBranchName(sessionId: string | null): string | null {
  if (!sessionId) return null;
  const stem = sessionId.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!stem) return null;
  return `ps/${stem.slice(0, 8)}`;
}

function isControlPlaneBridgeItem(itemType: string, itemId: string, data: Record<string, unknown>): boolean {
  if (itemType !== "commandExecution") {
    return false;
  }
  if (itemId.startsWith("codex-")) {
    return true;
  }
  if (itemId.startsWith("cp-step-")) {
    return true;
  }
  const cwd = typeof data.cwd === "string" ? data.cwd : "";
  if (cwd === "control-plane") {
    return true;
  }
  const command = typeof data.command === "string" ? data.command : "";
  if (command.startsWith("codex exec")) {
    return true;
  }
  if (/^POST\s+\/orchestrator\//.test(command)) {
    return true;
  }
  return false;
}

export default function Workspace({ initialSessionId }: { initialSessionId: string | null }) {
  const router = useRouter();
  const pathname = usePathname();

  const [user, setUser] = useState<AuthUser | null>(null);
  const [runtime, setRuntime] = useState<RuntimeInfo | null>(null);
  const [snapshot, setSnapshot] = useState<SnapshotInfo | null>(null);
  const [snapshotJob, setSnapshotJob] = useState<SnapshotJobInfo | null>(null);
  const [snapshotAgeSeconds, setSnapshotAgeSeconds] = useState<number | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(initialSessionId);
  const [selectedSession, setSelectedSession] = useState<SessionSummary | null>(null);
  const [events, setEvents] = useState<SessionEventEnvelope[]>([]);
  const [loadingSessionEvents, setLoadingSessionEvents] = useState(false);
  const [error, setError] = useState<string>("");
  const [creating, setCreating] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [repoId, setRepoId] = useState<string | null>(null);
  const [repoBranch, setRepoBranch] = useState<string>("develop");
  const [selectedModel, setSelectedModel] = useState<string>(MODEL_OPTIONS[0]);
  const [selectedThinking, setSelectedThinking] = useState<"low" | "medium" | "high" | "extra_high">("high");
  const [showChangesPanel, setShowChangesPanel] = useState(false);
  const [reviewDiffMode, setReviewDiffMode] = useState<ReviewDiffMode>("unified");
  const [showReviewFileTree, setShowReviewFileTree] = useState(false);
  const [reviewPanelWidth, setReviewPanelWidth] = useState(560);
  const [resizingReviewPanel, setResizingReviewPanel] = useState(false);
  const [selectedReviewedFileKey, setSelectedReviewedFileKey] = useState<string | null>(null);
  const [expandedReviewedFiles, setExpandedReviewedFiles] = useState<Set<string>>(new Set());
  const [expandedTools, setExpandedTools] = useState<Set<string>>(new Set());
  const [expandedTurnGroups, setExpandedTurnGroups] = useState<Set<string>>(new Set());
  const [, setWsConnected] = useState(false);
  const [, setUsingPolling] = useState(false);
  const [pendingInputsBySession, setPendingInputsBySession] = useState<Record<string, PendingInput[]>>({});
  const [stickToBottom, setStickToBottom] = useState(true);
  const [bootPhase, setBootPhase] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);

  const homeInputRef = useRef<HTMLTextAreaElement | null>(null);
  const sessionInputRef = useRef<HTMLTextAreaElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectAttemptRef = useRef(0);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const timelineBottomRef = useRef<HTMLDivElement | null>(null);
  const reviewResizeStartXRef = useRef(0);
  const reviewResizeStartWidthRef = useRef(560);
  const snapshotPollInFlightRef = useRef(false);
  const eventsRef = useRef<SessionEventEnvelope[]>([]);
  const latestSeqRef = useRef(0);

  const api = useCallback(async (path: string, init: RequestInit = {}) => {
    const method = (init.method || "GET").toUpperCase();
    const headers = new Headers(init.headers || {});

    if (method !== "GET") {
      const csrf = readCsrfToken();
      if (csrf) {
        headers.set("x-csrf-token", csrf);
      }
      if (!headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }
    }

    const response = await fetch(path, {
      ...init,
      headers,
      credentials: "include",
      cache: "no-store",
    });

    const payload = await parseResponseJson(response);
    if (!response.ok) {
      throw new Error(stringifyError(payload));
    }

    return payload;
  }, []);

  const latestSeq = useMemo(() => {
    if (!events.length) return 0;
    return events[events.length - 1].seq;
  }, [events]);

  useEffect(() => {
    eventsRef.current = events;
  }, [events]);

  useEffect(() => {
    latestSeqRef.current = latestSeq;
  }, [latestSeq]);

  const clearRealtime = useCallback(() => {
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    reconnectAttemptRef.current = 0;
    setWsConnected(false);
    setUsingPolling(false);
  }, []);

  const appendEvents = useCallback((incoming: SessionEventEnvelope[], sessionId: string | null) => {
    if (!incoming.length) return;

    const uniqueIncoming = [...incoming]
      .filter((event, index, all) => all.findIndex((candidate) => candidate.seq === event.seq) === index)
      .sort((a, b) => a.seq - b.seq);

    if (!uniqueIncoming.length) {
      return;
    }

    latestSeqRef.current = Math.max(latestSeqRef.current, ...uniqueIncoming.map((event) => event.seq));

    const known = new Set(eventsRef.current.map((event) => event.seq));
    const appendedEvents: SessionEventEnvelope[] = [];
    const mergedEvents = [...eventsRef.current];
    for (const event of uniqueIncoming) {
      if (!known.has(event.seq)) {
        mergedEvents.push(event);
        known.add(event.seq);
        appendedEvents.push(event);
      }
    }

    if (!appendedEvents.length) {
      return;
    }

    mergedEvents.sort((a, b) => a.seq - b.seq);
    eventsRef.current = mergedEvents;
    setEvents(mergedEvents);

    if (!sessionId) {
      return;
    }

    setPendingInputsBySession((prev) => {
      const pending = prev[sessionId] || [];
      if (!pending.length) {
        return prev;
      }

      let nextPending = pending;
      for (const event of appendedEvents) {
        if (event.type !== "turn.started") {
          continue;
        }

        const turnId = typeof event.turnId === "string" && event.turnId.length > 0 ? event.turnId : null;
        if (turnId) {
          const byTurnIdIndex = nextPending.findIndex((entry) => entry.turnId === turnId);
          if (byTurnIdIndex >= 0) {
            nextPending = nextPending.filter((_, index) => index !== byTurnIdIndex);
            continue;
          }
        }

        const input =
          event.data && typeof event.data.input === "string" ? event.data.input : String(event.data?.input ?? "");
        if (input) {
          nextPending = removeFirstPendingMatch(nextPending, input);
        } else if (nextPending.length > 0) {
          nextPending = nextPending.slice(1);
        }
      }

      if (nextPending === pending || nextPending.length === pending.length) {
        return prev;
      }

      return {
        ...prev,
        [sessionId]: nextPending,
      };
    });
  }, []);

  const syncEvents = useCallback(
    async (sessionId: string, afterSeq?: number) => {
      const resolvedAfterSeq = afterSeq ?? latestSeqRef.current;
      const result = (await api(
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/events?afterSeq=${encodeURIComponent(String(resolvedAfterSeq))}&limit=400`,
      )) as { events?: SessionEventEnvelope[] };
      appendEvents(result.events || [], sessionId);
    },
    [api, appendEvents],
  );

  const kickSync = useCallback(
    (sessionId: string, options?: { replay?: boolean }) => {
      const initialAfterSeq = options?.replay ? 0 : selectedSessionId === sessionId ? latestSeqRef.current : 0;
      void syncEvents(sessionId, initialAfterSeq);
      window.setTimeout(() => {
        if (selectedSessionId === sessionId) {
          void syncEvents(sessionId);
        }
      }, 160);
      window.setTimeout(() => {
        if (selectedSessionId === sessionId) {
          void syncEvents(sessionId);
        }
      }, 650);
    },
    [selectedSessionId, syncEvents],
  );

  const startPollingFallback = useCallback(
    (sessionId: string) => {
      if (pollTimerRef.current !== null) {
        return;
      }
      setUsingPolling(true);
      void syncEvents(sessionId);
      pollTimerRef.current = window.setInterval(() => {
        if (selectedSessionId === sessionId) {
          void syncEvents(sessionId);
        }
      }, 700);
    },
    [selectedSessionId, syncEvents],
  );

  const connectStream = useCallback(
    (sessionId: string) => {
      clearRealtime();
      const ws = new WebSocket(toWsStreamUrl(sessionId));
      wsRef.current = ws;

      ws.onopen = () => {
        if (wsRef.current !== ws) return;
        reconnectAttemptRef.current = 0;
        setWsConnected(true);
        setUsingPolling(false);
        setError((current) =>
          current === "Realtime stream disconnected. Falling back to fast polling." ? "" : current,
        );
        if (pollTimerRef.current !== null) {
          window.clearInterval(pollTimerRef.current);
          pollTimerRef.current = null;
        }
        void syncEvents(sessionId, 0);
      };

      ws.onmessage = (event) => {
        if (wsRef.current !== ws) return;
        try {
          const payload = JSON.parse(String(event.data)) as SessionEventEnvelope;
          if (payload && typeof payload.seq === "number") {
            appendEvents([payload], sessionId);
          }
        } catch {
          // ignore malformed payloads
        }
      };

      const handleDisconnect = () => {
        if (wsRef.current !== ws) return;
        setWsConnected(false);
        wsRef.current = null;
        setError("Realtime stream disconnected. Falling back to fast polling.");
        startPollingFallback(sessionId);

        if (reconnectTimerRef.current === null) {
          reconnectAttemptRef.current += 1;
          const delay = Math.min(4000, 600 + reconnectAttemptRef.current * 450);
          reconnectTimerRef.current = window.setTimeout(() => {
            reconnectTimerRef.current = null;
            if (selectedSessionId === sessionId) {
              connectStream(sessionId);
            }
          }, delay);
        }
      };

      ws.onerror = handleDisconnect;
      ws.onclose = handleDisconnect;
    },
    [appendEvents, clearRealtime, selectedSessionId, startPollingFallback, syncEvents],
  );

  const loadAuth = useCallback(async () => {
    try {
      const result = (await api("/auth/me")) as { user: AuthUser };
      setUser(result.user);
    } catch {
      setUser(null);
    }
  }, [api]);

  const loadRuntime = useCallback(async () => {
    if (!user) {
      setRuntime(null);
      return;
    }
    try {
      const result = (await api("/api/v1/runtime")) as RuntimeInfo;
      setRuntime(result);
    } catch {
      setRuntime(null);
    }
  }, [api, user]);

  const loadSessions = useCallback(async () => {
    if (!user) {
      setSessions([]);
      return;
    }
    const result = (await api("/api/v1/sessions?scope=all")) as {
      sessions?: SessionSummary[];
    };
    setSessions(sortSessions(result.sessions || []));
  }, [api, user]);

  const loadSnapshotStatus = useCallback(async () => {
    if (snapshotPollInFlightRef.current) {
      return;
    }
    snapshotPollInFlightRef.current = true;
    if (!user) {
      setSnapshot(null);
      setSnapshotJob(null);
      setSnapshotAgeSeconds(null);
      snapshotPollInFlightRef.current = false;
      return;
    }
    try {
      const result = (await api("/api/v1/runtime/snapshots")) as SnapshotStatusResponse;
      setSnapshot(result.snapshot || null);
      setSnapshotJob(result.inProgressJob || null);
      setSnapshotAgeSeconds(typeof result.ageSeconds === "number" ? result.ageSeconds : null);
    } catch {
      setSnapshot(null);
      setSnapshotJob(null);
      setSnapshotAgeSeconds(null);
    } finally {
      snapshotPollInFlightRef.current = false;
    }
  }, [api, user]);

  const loadSessionData = useCallback(
    async (sessionId: string): Promise<{ session: SessionSummary; events: SessionEventEnvelope[] }> => {
      const meta = (await api(`/api/v1/sessions/${encodeURIComponent(sessionId)}`)) as { session: SessionSummary };

      const hydrated: SessionEventEnvelope[] = [];
      let afterSeq = 0;
      const pageLimit = 500;
      const maxPages = 40;

      for (let page = 0; page < maxPages; page += 1) {
        const replay = (await api(
          `/api/v1/sessions/${encodeURIComponent(sessionId)}/events?afterSeq=${encodeURIComponent(String(afterSeq))}&limit=${pageLimit}`,
        )) as {
          events?: SessionEventEnvelope[];
          nextAfterSeq?: number | null;
        };
        const chunk = (replay.events || []).sort((a, b) => a.seq - b.seq);
        if (!chunk.length) {
          break;
        }
        hydrated.push(...chunk);
        const nextAfter = typeof replay.nextAfterSeq === "number" ? replay.nextAfterSeq : chunk[chunk.length - 1].seq;
        if (nextAfter <= afterSeq) {
          break;
        }
        afterSeq = nextAfter;
        if (chunk.length < pageLimit) {
          break;
        }
      }

      return {
        session: meta.session,
        events: hydrated,
      };
    },
    [api],
  );

  const ensureRepoId = useCallback(async () => {
    if (repoId) {
      return repoId;
    }

    const result = (await api("/api/v1/repos")) as {
      repos?: Array<{ id: string; githubFullName?: string; defaultBranch?: string }>;
    };
    const repos = result.repos || [];
    const preferred =
      repos.find((repo) => repo.id === DEFAULT_REPO_ID) ||
      repos.find((repo) => repo.githubFullName === DEFAULT_REPO_FULL_NAME) ||
      repos[0];

    if (!preferred) {
      throw new Error("No repos are available. Add a repo first via /api/v1/repos.");
    }
    setRepoId(preferred.id);
    setRepoBranch(preferred.defaultBranch || "develop");
    return preferred.id;
  }, [api, repoId]);

  const queuePendingInput = useCallback((sessionId: string, prompt: string) => {
    const normalized = prompt.trim();
    if (!normalized) {
      return;
    }
    setPendingInputsBySession((prev) => {
      const existing = prev[sessionId] || [];
      if (existing[existing.length - 1]?.text.trim() === normalized) {
        return prev;
      }
      return {
        ...prev,
        [sessionId]: [...existing, { id: crypto.randomUUID(), text: normalized }],
      };
    });
  }, []);

  const assignPendingTurnId = useCallback((sessionId: string, prompt: string, turnId: string | null | undefined) => {
    const normalized = prompt.trim();
    if (!normalized || !turnId) {
      return;
    }
    setPendingInputsBySession((prev) => {
      const existing = prev[sessionId] || [];
      if (!existing.length) {
        return prev;
      }
      const next = [...existing];
      for (let index = next.length - 1; index >= 0; index -= 1) {
        if (!next[index].turnId && next[index].text.trim() === normalized) {
          next[index] = { ...next[index], turnId };
          return {
            ...prev,
            [sessionId]: next,
          };
        }
      }
      return prev;
    });
  }, []);

  const updateBootstrapPhase = useCallback((sessionId: string, prompt: string, phase: string | null) => {
    if (!phase) {
      clearSessionBootstrap(sessionId);
      setBootPhase(null);
      return;
    }
    writeSessionBootstrap(sessionId, {
      prompt,
      phase,
      createdAt: Date.now(),
    });
    setBootPhase(phase);
  }, []);

  const createSessionWithPrompt = useCallback(async () => {
    const prompt = String(homeInputRef.current?.value || "").trim();
    if (!prompt || creating) {
      return;
    }

    setCreating(true);
    setError("");
    if (homeInputRef.current) {
      homeInputRef.current.value = "";
    }
    let sessionIdForBoot: string | null = null;
    try {
      const resolvedRepoId = await ensureRepoId();
      const created = (await api("/api/v1/sessions", {
        method: "POST",
        body: JSON.stringify({ repoId: resolvedRepoId, branch: repoBranch || "develop" }),
      })) as { session?: SessionSummary };

      const sessionId = created.session?.sessionId;
      if (!sessionId) {
        throw new Error("Failed to create session.");
      }
      sessionIdForBoot = sessionId;
      updateBootstrapPhase(sessionId, prompt, "Spinning up sandbox...");

      // Set session ID directly so the session view renders immediately,
      // then also push the URL so browser history updates
      setSelectedSessionId(sessionId);
      router.push(toSessionPath(sessionId));
      queuePendingInput(sessionId, prompt);

      const hasReadySnapshot = Boolean(snapshot?.modalSnapshotId && snapshot.status === "ready");
      updateBootstrapPhase(sessionId, prompt, hasReadySnapshot ? "Restoring from snapshot..." : "Cloning repo...");
      // Small delay so the phase is visible before we fire the turn
      await new Promise((r) => setTimeout(r, 400));

      updateBootstrapPhase(sessionId, prompt, "Starting reasoning...");
      const started = (await api(`/api/v1/sessions/${encodeURIComponent(sessionId)}/turns`, {
        method: "POST",
        body: JSON.stringify({
          input: prompt,
          model: selectedModel,
          reasoningEffort: selectedThinking,
        }),
      })) as { turnId?: string | null };
      assignPendingTurnId(sessionId, prompt, started.turnId);

      kickSync(sessionId, { replay: true });
      await loadSessions();
    } catch (cause) {
      if (sessionIdForBoot) {
        clearSessionBootstrap(sessionIdForBoot);
      }
      setBootPhase(null);
      setError(cause instanceof Error ? cause.message : "Failed to create session.");
    } finally {
      setCreating(false);
    }
  }, [
    api,
    assignPendingTurnId,
    creating,
    ensureRepoId,
    kickSync,
    loadSessions,
    queuePendingInput,
    repoBranch,
    router,
    selectedModel,
    selectedThinking,
    snapshot?.modalSnapshotId,
    snapshot?.status,
    updateBootstrapPhase,
  ]);

  const sendFollowup = useCallback(async () => {
    const sessionId = selectedSessionId;
    const prompt = String(sessionInputRef.current?.value || "").trim();
    if (!sessionId || !prompt || submitting || Boolean(bootPhase)) {
      return;
    }

    let hasActiveTurn = false;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i];
      if (event.type === "turn.completed" || event.type === "turn.interrupted" || event.type === "sandbox.error") {
        break;
      }
      if (event.type === "turn.started" || event.type === "turn.phase" || event.type === "turn.item.started") {
        hasActiveTurn = true;
        break;
      }
    }
    if (hasActiveTurn) {
      return;
    }

    setSubmitting(true);
    setError("");
    try {
      queuePendingInput(sessionId, prompt);
      const started = (await api(`/api/v1/sessions/${encodeURIComponent(sessionId)}/turns`, {
        method: "POST",
        body: JSON.stringify({
          input: prompt,
          model: selectedModel,
          reasoningEffort: selectedThinking,
        }),
      })) as { turnId?: string | null };
      assignPendingTurnId(sessionId, prompt, started.turnId);
      if (sessionInputRef.current) {
        sessionInputRef.current.value = "";
      }
      kickSync(sessionId);
      void loadSessions();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to send follow-up.");
    } finally {
      setSubmitting(false);
    }
  }, [
    api,
    assignPendingTurnId,
    bootPhase,
    events,
    kickSync,
    loadSessions,
    queuePendingInput,
    selectedModel,
    selectedSessionId,
    selectedThinking,
    submitting,
  ]);

  const interruptTurn = useCallback(async () => {
    if (!selectedSessionId) return;
    try {
      await api(`/api/v1/sessions/${encodeURIComponent(selectedSessionId)}/interrupt`, {
        method: "POST",
        body: "{}",
      });
      kickSync(selectedSessionId);
      void loadSessions();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to interrupt.");
    }
  }, [api, kickSync, loadSessions, selectedSessionId]);

  const terminateSession = useCallback(async () => {
    if (!selectedSessionId) return;
    try {
      await api(`/api/v1/sessions/${encodeURIComponent(selectedSessionId)}/terminate`, {
        method: "POST",
        body: "{}",
      });
      kickSync(selectedSessionId);
      void loadSessions();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to terminate session.");
    }
  }, [api, kickSync, loadSessions, selectedSessionId]);

  const logout = useCallback(async () => {
    try {
      await api("/auth/logout", { method: "POST", body: "{}" });
    } catch {
      // ignore
    }
    clearRealtime();
    setUser(null);
    setRuntime(null);
    setSnapshot(null);
    setSnapshotJob(null);
    setSnapshotAgeSeconds(null);
    setSessions([]);
    setEvents([]);
    setSelectedSession(null);
    setSelectedSessionId(null);
    router.push("/");
  }, [api, clearRealtime, router]);

  useEffect(() => {
    setSelectedSessionId(initialSessionId);
  }, [initialSessionId]);

  useEffect(() => {
    void loadAuth();
  }, [loadAuth]);

  useEffect(() => {
    void loadRuntime();
    void loadSnapshotStatus();
    void loadSessions();
  }, [loadRuntime, loadSessions, loadSnapshotStatus]);

  useEffect(() => {
    if (!user) return;
    const timer = window.setInterval(() => {
      void loadSessions();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [loadSessions, user]);

  useEffect(() => {
    if (!user) return;
    const timer = window.setInterval(() => {
      void loadSnapshotStatus();
    }, 4000);
    return () => window.clearInterval(timer);
  }, [loadSnapshotStatus, user]);

  useEffect(() => {
    if (!selectedSessionId || !user) {
      clearRealtime();
      setSelectedSession(null);
      setEvents([]);
      eventsRef.current = [];
      latestSeqRef.current = 0;
      setLoadingSessionEvents(false);
      return;
    }

    let cancelled = false;
    setExpandedTools(new Set());
    setExpandedTurnGroups(new Set());
    setSelectedSession(null);
    setEvents([]);
    eventsRef.current = [];
    latestSeqRef.current = 0;
    setLoadingSessionEvents(true);
    connectStream(selectedSessionId);
    void loadSessionData(selectedSessionId)
      .then((result) => {
        if (cancelled) {
          return;
        }
        setSelectedSession(result.session);
        appendEvents(result.events, selectedSessionId);
      })
      .catch((cause) => {
        if (cancelled) {
          return;
        }
        setError(cause instanceof Error ? cause.message : "Failed to load session.");
      })
      .then(() => {
        if (!cancelled) {
          void syncEvents(selectedSessionId, latestSeqRef.current);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingSessionEvents(false);
        }
      });

    return () => {
      cancelled = true;
      clearRealtime();
    };
  }, [appendEvents, clearRealtime, connectStream, loadSessionData, selectedSessionId, syncEvents, user]);

  useEffect(() => {
    if (!pathname.startsWith("/sessions/")) {
      setSelectedSessionId(null);
      return;
    }
    const fromPath = safeDecode(pathname.replace("/sessions/", ""));
    setSelectedSessionId(fromPath || null);
  }, [pathname]);

  useEffect(() => {
    if (!selectedSessionId) {
      setBootPhase(null);
      return;
    }

    const boot = readSessionBootstrap(selectedSessionId);
    if (!boot) {
      return;
    }

    // Drop stale startup indicators from older tab state.
    if (Date.now() - boot.createdAt > 10 * 60 * 1000) {
      clearSessionBootstrap(selectedSessionId);
      return;
    }

    setBootPhase(boot.phase);
    queuePendingInput(selectedSessionId, boot.prompt);
  }, [queuePendingInput, selectedSessionId]);

  useEffect(() => {
    if (!selectedSessionId) {
      return;
    }
    const boot = readSessionBootstrap(selectedSessionId);
    if (!boot) {
      return;
    }

    const hasTurnActivity = events.some(
      (event) =>
        event.type === "turn.item.started" ||
        event.type === "turn.command.delta" ||
        event.type === "turn.file.delta" ||
        event.type === "turn.output.delta" ||
        event.type === "turn.completed" ||
        event.type === "turn.interrupted" ||
        event.type === "sandbox.error",
    );

    if (!hasTurnActivity) {
      return;
    }

    clearSessionBootstrap(selectedSessionId);
    setBootPhase(null);
  }, [events, selectedSessionId]);

  const pendingInputs = selectedSessionId ? pendingInputsBySession[selectedSessionId] || [] : [];

  const timeline = useMemo<TimelineEntry[]>(() => {
    const rows: TimelineEntry[] = [];
    const toolByItemId = new Map<string, number>();
    const hiddenControlPlaneItemIds = new Set<string>();
    const seenTurnIds = new Set<string>();
    const userEntryTurnIds = new Set<string>();

    for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
      const actorEmail = event.actorEmail;
      const turnId = typeof event.turnId === "string" ? event.turnId : undefined;
      if (turnId) {
        seenTurnIds.add(turnId);
      }

      if (event.type === "turn.started") {
        const data = asRecord(event.data);
        const text = typeof data.input === "string" ? data.input : String(data.input ?? "");
        if (text) {
          rows.push({ kind: "user", id: `u-${event.seq}`, text, actorEmail, turnId });
          if (turnId) {
            userEntryTurnIds.add(turnId);
          }
        }
        continue;
      }

      if (event.type === "turn.item.started") {
        const data = asRecord(event.data);
        const itemType = normalizeItemType(typeof data.itemType === "string" ? data.itemType : "tool");
        if (itemType === "userMessage" || itemType === "agentMessage") {
          continue;
        }

        const itemId = typeof data.itemId === "string" ? data.itemId : `item-${event.seq}`;
        if (isControlPlaneBridgeItem(itemType, itemId, data)) {
          hiddenControlPlaneItemIds.add(itemId);
          continue;
        }
        const entry: TimelineEntry = {
          kind: "tool",
          id: `ts-${event.seq}`,
          itemId,
          itemType,
          title: toolTitle(itemType, data),
          detail: toolDetail(itemType, data),
          output: "",
          status: "running",
          filePath:
            typeof data.filePath === "string"
              ? data.filePath
              : typeof data.fileName === "string"
                ? data.fileName
                : undefined,
          actorEmail,
          turnId,
        };
        rows.push(entry);
        toolByItemId.set(itemId, rows.length - 1);
        continue;
      }

      if (event.type === "turn.item.completed") {
        const data = asRecord(event.data);
        const itemType = normalizeItemType(typeof data.itemType === "string" ? data.itemType : "tool");
        if (itemType === "userMessage" || itemType === "agentMessage") {
          continue;
        }

        const itemId = typeof data.itemId === "string" ? data.itemId : `item-${event.seq}`;
        if (isControlPlaneBridgeItem(itemType, itemId, data)) {
          hiddenControlPlaneItemIds.add(itemId);
          continue;
        }
        const rawStatus = typeof data.status === "string" ? data.status : "completed";
        const status: ToolStatus =
          rawStatus === "failed" ? "failed" : rawStatus === "interrupted" ? "interrupted" : "completed";

        const existingIndex = toolByItemId.get(itemId);
        if (existingIndex !== undefined) {
          const existing = rows[existingIndex];
          if (existing.kind === "tool") {
            existing.status = status;
            existing.actorEmail = existing.actorEmail || actorEmail;
            if (!existing.detail) {
              existing.detail = toolDetail(itemType, data);
            }
            if (!existing.filePath) {
              if (typeof data.filePath === "string") {
                existing.filePath = data.filePath;
              } else if (typeof data.fileName === "string") {
                existing.filePath = data.fileName;
              }
            }
          }
        } else {
          rows.push({
            kind: "tool",
            id: `tc-${event.seq}`,
            itemId,
            itemType,
            title: toolTitle(itemType, data),
            detail: toolDetail(itemType, data),
            output: "",
            status,
            filePath:
              typeof data.filePath === "string"
                ? data.filePath
                : typeof data.fileName === "string"
                  ? data.fileName
                  : undefined,
            actorEmail,
            turnId,
          });
        }
        continue;
      }

      if (event.type === "turn.command.delta" || event.type === "turn.file.delta") {
        const data = asRecord(event.data);
        const itemId = typeof data.itemId === "string" ? data.itemId : `delta-${event.seq}`;
        if (itemId.startsWith("cp-step-") || hiddenControlPlaneItemIds.has(itemId)) {
          hiddenControlPlaneItemIds.add(itemId);
          continue;
        }
        const chunk = typeof data.text === "string" ? data.text : "";
        if (!chunk) continue;

        const existingIndex = toolByItemId.get(itemId);
        if (existingIndex !== undefined) {
          const existing = rows[existingIndex];
          if (existing.kind === "tool") {
            existing.output += chunk;
          }
        } else {
          const itemType = event.type === "turn.command.delta" ? "commandExecution" : "fileChange";
          rows.push({
            kind: "tool",
            id: `td-${event.seq}`,
            itemId,
            itemType,
            title: itemType === "commandExecution" ? "Ran command" : "Updated files",
            detail: "",
            output: chunk,
            status: "running",
            actorEmail,
            turnId,
          });
          toolByItemId.set(itemId, rows.length - 1);
        }
        continue;
      }

      if (event.type === "turn.diff.updated") {
        const data = asRecord(event.data);
        const diff = typeof data.diff === "string" ? data.diff : "";
        if (!diff) continue;
        rows.push({
          kind: "tool",
          id: `diff-${event.seq}`,
          itemId: `diff-${event.seq}`,
          itemType: "diff",
          title: "Diff updated",
          detail: "",
          output: diff,
          status: "completed",
          actorEmail,
          turnId,
        });
        continue;
      }

      if (event.type === "turn.output.delta") {
        const data = asRecord(event.data);
        const text = typeof data.text === "string" ? data.text : "";
        if (!text) continue;
        const previous = rows[rows.length - 1];
        if (previous && previous.kind === "assistant" && previous.turnId === turnId) {
          previous.text += text;
          previous.actorEmail = previous.actorEmail || actorEmail;
        } else {
          rows.push({ kind: "assistant", id: `a-${event.seq}`, text, actorEmail, turnId });
        }
        continue;
      }

      if (event.type === "turn.interrupted") {
        rows.push({ kind: "system", id: `i-${event.seq}`, text: "Turn interrupted.", level: "error", actorEmail, turnId });
        continue;
      }

      if (event.type === "session.terminated") {
        rows.push({ kind: "system", id: `t-${event.seq}`, text: "Session terminated.", level: "error", actorEmail, turnId });
        continue;
      }

      if (event.type === "sandbox.error") {
        const data = asRecord(event.data);
        const message = typeof data.message === "string" ? data.message : "Runtime error.";
        rows.push({ kind: "system", id: `e-${event.seq}`, text: message, level: "error", actorEmail, turnId });
      }
    }

    pendingInputs.forEach((pendingInput, index) => {
      const hasTurnActivity = Boolean(pendingInput.turnId && seenTurnIds.has(pendingInput.turnId));
      const hasRenderedUserEntry = Boolean(pendingInput.turnId && userEntryTurnIds.has(pendingInput.turnId));
      if (hasRenderedUserEntry) {
        return;
      }
      rows.push({
        kind: "user",
        id: pendingInput.id || `pending-${index}`,
        text: pendingInput.text,
        pending: !hasTurnActivity,
        actorEmail: user?.email,
        turnId: pendingInput.turnId || `pending-${index}`,
      });
    });

    return rows;
  }, [events, pendingInputs, user?.email]);

  const activePhase = useMemo<"idle" | "thinking" | "responding">(() => {
    if (bootPhase || submitting || pendingInputs.length > 0) {
      return "thinking";
    }
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i];
      if (event.type === "turn.completed" || event.type === "turn.interrupted" || event.type === "sandbox.error") {
        return "idle";
      }
      if (event.type === "turn.phase") {
        const data = asRecord(event.data);
        const phase = typeof data.phase === "string" ? data.phase : "";
        if (phase === "thinking" || phase === "responding") {
          return phase;
        }
      }
      // turn.started without a preceding completion means the turn is active
      if (event.type === "turn.started" || event.type === "turn.item.started") {
        return "thinking";
      }
    }
    return "idle";
  }, [bootPhase, events, pendingInputs.length, submitting]);

  // Group flat timeline entries into turn groups
  const turnGroups = useMemo<TurnGroup[]>(() => {
    const groups: TurnGroup[] = [];
    const groupsById = new Map<string, TurnGroup>();
    let current: TurnGroup | null = null;

    const turnMeta = new Map<string, { startedAt: string | null; completedAt: string | null }>();
    const turnOrder: string[] = [];
    for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
      const turnId = typeof event.turnId === "string" ? event.turnId : "";
      if (!turnId) continue;
      if (!turnMeta.has(turnId)) {
        turnMeta.set(turnId, { startedAt: null, completedAt: null });
        turnOrder.push(turnId);
      }
      const meta = turnMeta.get(turnId)!;
      if (event.type === "turn.started") {
        meta.startedAt = event.ts || meta.startedAt;
      }
      if (
        (event.type === "turn.completed" || event.type === "turn.interrupted" || event.type === "sandbox.error") &&
        !meta.completedAt
      ) {
        meta.completedAt = event.ts || null;
      }
    }

    const ensureGroup = (id: string, turnId: string | null): TurnGroup => {
      const existing = groupsById.get(id);
      if (existing) {
        return existing;
      }
      const created: TurnGroup = {
        id,
        turnId,
        userEntry: null,
        activityEntries: [],
        durationMs: null,
        isActive: false,
      };
      groupsById.set(id, created);
      groups.push(created);
      return created;
    };

    for (const entry of timeline) {
      const entryTurnId = typeof entry.turnId === "string" && entry.turnId.length > 0 ? entry.turnId : null;
      const groupId = entryTurnId
        ? `turn-${entryTurnId}`
        : entry.kind === "user"
          ? `turn-${entry.id}`
          : current
            ? current.id
            : `turn-headless-${entry.id}`;
      const group = ensureGroup(groupId, entryTurnId);
      current = group;

      if (entry.kind === "user") {
        group.userEntry = entry;
      } else {
        group.activityEntries.push(entry);
      }
    }

    const lastTurnId = turnOrder.length > 0 ? turnOrder[turnOrder.length - 1] : null;
    for (let idx = 0; idx < groups.length; idx += 1) {
      const group = groups[idx];
      if (group.turnId && turnMeta.has(group.turnId)) {
        const meta = turnMeta.get(group.turnId)!;
        if (meta.startedAt && meta.completedAt) {
          group.durationMs = new Date(meta.completedAt).getTime() - new Date(meta.startedAt).getTime();
        } else {
          group.durationMs = null;
        }
        group.isActive = activePhase !== "idle" && group.turnId === lastTurnId && !meta.completedAt;
      } else {
        group.durationMs = null;
        group.isActive = activePhase !== "idle" && idx === groups.length - 1;
      }
    }

    return groups;
  }, [timeline, events, activePhase]);

  useEffect(() => {
    setExpandedTurnGroups((prev) => {
      const validIds = new Set(turnGroups.map((group) => group.id));
      const next = new Set([...prev].filter((id) => validIds.has(id)));
      const unchanged = next.size === prev.size && [...next].every((id) => prev.has(id));
      return unchanged ? prev : next;
    });
  }, [turnGroups]);

  const reviewedFiles = useMemo<ReviewedFile[]>(() => {
    const byKey = new Map<string, ReviewedFile>();
    timeline.forEach((entry, index) => {
      if (entry.kind !== "tool") return;
      if (entry.itemType !== "fileChange" && entry.itemType !== "diff") return;

      const titlePathRaw = entry.title.startsWith("Edited ") ? entry.title.replace(/^Edited\s+/, "").trim() : "";
      const titlePath = titlePathRaw.toLowerCase() === "files" ? "" : titlePathRaw;
      const diff = entry.output || "";
      const inferredFromDiff = extractPathFromDiff(diff);
      const rawPath = entry.filePath || titlePath || inferredFromDiff;
      const path = normalizeDiffPathCandidate(rawPath);
      if (!path) {
        return;
      }
      const key = path.toLowerCase();
      const counts = parseDiffCounts(diff);
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, {
          key,
          path,
          additions: counts.add,
          deletions: counts.del,
          diff,
          updatedAt: index,
        });
        return;
      }

      existing.updatedAt = index;
      if (diff.trim()) {
        existing.diff = diff;
      }
      existing.additions = counts.add || existing.additions;
      existing.deletions = counts.del || existing.deletions;
    });

    return [...byKey.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }, [timeline]);

  const diffStats = useMemo(() => {
    return {
      filesChanged: reviewedFiles.length,
      additions: reviewedFiles.reduce((sum, file) => sum + file.additions, 0),
      deletions: reviewedFiles.reduce((sum, file) => sum + file.deletions, 0),
    };
  }, [reviewedFiles]);

  const selectedReviewedFile = useMemo(() => {
    if (!reviewedFiles.length) return null;
    if (!selectedReviewedFileKey) return reviewedFiles[0];
    return reviewedFiles.find((file) => file.key === selectedReviewedFileKey) || reviewedFiles[0];
  }, [reviewedFiles, selectedReviewedFileKey]);

  const groupedSessions = useMemo(() => {
    const groups: Record<string, SessionSummary[]> = {};
    for (const session of sessions) {
      const key = session.repoId || "default";
      if (!groups[key]) groups[key] = [];
      groups[key].push(session);
    }
    return Object.entries(groups).sort(([a], [b]) => a.localeCompare(b));
  }, [sessions]);

  const runtimeLabel = runtime?.executionMode === "sandbox-api" ? "Modal sandbox" : "Local simulation";

  const hasReadySnapshot = Boolean(snapshot?.modalSnapshotId && snapshot.status === "ready");
  const snapshotAgeLabel = useMemo(() => formatAgeFromSeconds(snapshotAgeSeconds), [snapshotAgeSeconds]);
  const snapshotCreatedLabel = useMemo(() => formatAbsoluteDate(snapshot?.createdAt), [snapshot?.createdAt]);

  const runtimeStatus = useMemo(() => {
    if (runtime?.coordinationMode === "modal_native") {
      if (hasReadySnapshot) {
        return `Snapshot ready (${snapshotAgeLabel})`;
      }
      if (snapshotJob && (snapshotJob.status === "queued" || snapshotJob.status === "running")) {
        return `Snapshot ${snapshotJob.status}`;
      }
      return "Cold fallback (no ready snapshot)";
    }
    if (!runtime?.sandboxConfigured && runtime?.executionMode !== "sandbox-api") {
      return "No sandbox URL configured";
    }
    if (runtime?.executionMode === "sandbox-api") {
      return "Connected to Modal runtime";
    }
    return "Using durable-object simulation";
  }, [hasReadySnapshot, runtime, snapshotAgeLabel, snapshotJob]);

  const sessionGitBranch = useMemo(() => sessionGitBranchName(selectedSessionId), [selectedSessionId]);

  const codexRunning = activePhase !== "idle" || Boolean(bootPhase);

  const setToolExpanded = useCallback((id: string, open: boolean) => {
    setExpandedTools((prev) => {
      const next = new Set(prev);
      if (open) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  }, []);

  const renderActivityEntry = (entry: ActivityEntry): ReactElement | null => {
    if (entry.kind === "assistant") {
      return <MarkdownMessage content={entry.text} />;
    }

    if (entry.kind === "system") {
      return (
        <div
          className={cn(
            "max-w-[min(920px,100%)] rounded-lg border px-3 py-2 text-xs",
            entry.level === "error"
              ? "border-red-500/35 bg-red-500/10 text-red-200"
              : "border-border/80 bg-muted/30 text-zinc-300",
          )}
        >
          <div>{entry.text}</div>
        </div>
      );
    }

    const toolExpanded = expandedTools.has(entry.id);
    const running = entry.status === "running" || entry.status === "pending";
    const outputText = entry.output.trim();
    const isFileEntry = entry.itemType === "fileChange" || entry.itemType === "diff";
    const isCommand = entry.itemType === "commandExecution";
    const lineCounts = isFileEntry ? parseDiffCounts(entry.output || "") : null;
    const fileName = isFileEntry ? entry.title.replace(/^Edited\s+/, "").replace(/^Updated files$/, "") : "";

    const collapsedLabel = (() => {
      if (isFileEntry && fileName) {
        return (
          <span className="text-[13.5px] leading-relaxed">
            <span className="text-zinc-400 transition-colors group-hover:text-zinc-100">Edited </span>
            <span className="text-blue-400">{fileName}</span>
            {lineCounts && (lineCounts.add > 0 || lineCounts.del > 0) ? (
              <span className="ml-2">
                {lineCounts.add > 0 ? <span className="text-emerald-400">+{lineCounts.add}</span> : null}
                {lineCounts.add > 0 && lineCounts.del > 0 ? <span className="text-zinc-500"> </span> : null}
                {lineCounts.del > 0 ? <span className="text-red-400">-{lineCounts.del}</span> : null}
              </span>
            ) : null}
          </span>
        );
      }
      if (isCommand) {
        return (
          <span className="text-[13.5px] leading-relaxed text-zinc-400 transition-colors group-hover:text-zinc-100">
            Ran {entry.detail || "command"}
          </span>
        );
      }
      return (
        <span className="text-[13.5px] leading-relaxed text-zinc-400 transition-colors group-hover:text-zinc-100">
          {entry.title}
          {entry.detail ? ` ${entry.detail}` : ""}
        </span>
      );
    })();

    const expandedContent = (() => {
      if (!outputText && !entry.detail) return null;
      if (isCommand) {
        return (
          <div className="p-4">
            <div className="mb-2 text-xs text-zinc-500">bash</div>
            <div className="font-mono text-xs text-zinc-100">$ {entry.detail}</div>
            {outputText ? (
              <pre className="mt-3 max-h-[320px] overflow-auto font-mono text-xs leading-relaxed text-zinc-400">{outputText}</pre>
            ) : null}
          </div>
        );
      }
      const content = outputText || entry.detail || "";
      if (!content) return null;
      return <pre className="max-h-[360px] overflow-auto p-4 font-mono text-xs leading-relaxed text-zinc-300">{content}</pre>;
    })();

    return (
      <Collapsible
        key={entry.id}
        open={toolExpanded}
        onOpenChange={(open) => setToolExpanded(entry.id, open)}
        className="max-w-[min(920px,100%)]"
      >
        <CollapsibleTrigger asChild>
          <button
            className={cn(
              "group flex w-full items-start gap-2 py-0.5 text-left",
              running && "animate-pulse",
            )}
          >
            <span className="mt-0.5 text-zinc-500">{toolIcon(entry.itemType)}</span>
            <span className="min-w-0 flex-1">
              {toolExpanded ? (
                <span className="text-[13.5px] leading-relaxed text-zinc-300">
                  {isCommand ? "Ran command" : isFileEntry ? `Edited ${fileName || "files"}` : entry.title}
                </span>
              ) : (
                collapsedLabel
              )}
            </span>
            {running ? (
              <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-zinc-500" />
            ) : (
              <ChevronRight
                className={cn(
                  "mt-0.5 h-4 w-4 shrink-0 text-zinc-500 transition-all duration-200",
                  toolExpanded ? "rotate-90 opacity-100" : "rotate-0 opacity-0 group-hover:opacity-100",
                )}
              />
            )}
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent className="collapsible-animate overflow-hidden">
          <div className="mt-1.5 overflow-hidden rounded-xl bg-[#1a1d24]">
            {expandedContent || (
              <div className="p-4 text-xs text-zinc-500">
                {entry.detail ? `summary: ${entry.detail}` : ""}
                {entry.actorEmail ? `\nperformed by: ${entry.actorEmail}` : ""}
              </div>
            )}
            <div className="flex justify-end px-4 pb-3">
              {entry.status === "completed" ? (
                <span className="flex items-center gap-1.5 text-sm text-zinc-400">
                  <Check className="h-4 w-4" />
                  Success
                </span>
              ) : entry.status === "failed" ? (
                <span className="flex items-center gap-1.5 text-sm text-red-400">
                  <X className="h-4 w-4" />
                  Failed
                </span>
              ) : entry.status === "running" ? (
                <span className="flex items-center gap-1.5 text-sm text-zinc-400">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Running
                </span>
              ) : null}
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>
    );
  };

  const setReviewedFileExpanded = useCallback((key: string, open: boolean) => {
    setExpandedReviewedFiles((prev) => {
      const next = new Set(prev);
      if (open) {
        next.add(key);
      } else {
        next.delete(key);
      }
      return next;
    });
  }, []);

  const beginReviewPanelResize = useCallback((clientX: number) => {
    reviewResizeStartXRef.current = clientX;
    reviewResizeStartWidthRef.current = reviewPanelWidth;
    setResizingReviewPanel(true);
  }, [reviewPanelWidth]);

  const prevReviewedKeysRef = useRef<string>("");
  useEffect(() => {
    const keysStr = reviewedFiles.map((f) => f.key).join("\n");
    if (keysStr === prevReviewedKeysRef.current) return;
    prevReviewedKeysRef.current = keysStr;

    if (!reviewedFiles.length) {
      setSelectedReviewedFileKey(null);
      setExpandedReviewedFiles(new Set());
      setShowChangesPanel(false);
      return;
    }
    setSelectedReviewedFileKey((prev) => {
      if (prev && reviewedFiles.some((file) => file.key === prev)) return prev;
      return reviewedFiles[0].key;
    });
    setExpandedReviewedFiles((prev) => {
      const next = new Set([...prev].filter((key) => reviewedFiles.some((file) => file.key === key)));
      if (next.size === 0) {
        next.add(reviewedFiles[0].key);
      }
      return next;
    });
  }, [reviewedFiles]);

  useEffect(() => {
    setSelectedReviewedFileKey(null);
    setExpandedReviewedFiles(new Set());
    setShowChangesPanel(false);
    setShowReviewFileTree(false);
    setReviewDiffMode("unified");
  }, [selectedSessionId]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const savedModel = window.localStorage.getItem("magical:model");
    const savedThinking = window.localStorage.getItem("magical:thinking");
    if (savedModel && MODEL_OPTIONS.includes(savedModel)) {
      setSelectedModel(savedModel);
    }
    if (savedThinking === "low" || savedThinking === "medium" || savedThinking === "high" || savedThinking === "extra_high") {
      setSelectedThinking(savedThinking);
    }
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    window.localStorage.setItem("magical:model", selectedModel);
    window.localStorage.setItem("magical:thinking", selectedThinking);
  }, [selectedModel, selectedThinking]);

  useEffect(() => {
    if (!resizingReviewPanel) {
      return;
    }

    const onPointerMove = (event: PointerEvent) => {
      const delta = reviewResizeStartXRef.current - event.clientX;
      const maxWidth = Math.min(REVIEW_PANEL_MAX_WIDTH, Math.max(REVIEW_PANEL_MIN_WIDTH, window.innerWidth - 320));
      const next = Math.min(
        maxWidth,
        Math.max(REVIEW_PANEL_MIN_WIDTH, reviewResizeStartWidthRef.current + delta),
      );
      setReviewPanelWidth(next);
    };

    const stopResize = () => {
      setResizingReviewPanel(false);
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", stopResize);
    window.addEventListener("pointercancel", stopResize);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", stopResize);
      window.removeEventListener("pointercancel", stopResize);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
  }, [resizingReviewPanel]);

  useEffect(() => {
    if (!stickToBottom) {
      return;
    }
    timelineBottomRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
  }, [latestSeq, pendingInputs.length, stickToBottom]);

  return (
    <div
      className="w-full overflow-hidden"
      style={{
        height: "100vh",
        minHeight: "100dvh",
      }}
    >
      <div
        className="relative flex w-full overflow-hidden bg-[#0d0f12]/95 backdrop-blur"
        style={{ height: "100%" }}
      >
        <aside
          className={cn(
            "flex min-h-0 flex-col border-r border-border/80 bg-[#141519] transition-all duration-200 ease-in-out",
            sidebarOpen ? "w-[272px] min-w-[272px]" : "w-0 min-w-0 overflow-hidden border-r-0",
          )}
        >
          <div className="flex items-center justify-between px-2 pb-1 pt-3">
            <Button
              variant="ghost"
              size="sm"
              className="h-8 flex-1 justify-start gap-2.5 rounded-md px-2.5 text-[13px] text-zinc-200 hover:bg-zinc-800/60"
              onClick={() => {
                void router.push("/");
              }}
            >
              <Pencil className="h-4 w-4 text-zinc-400" />
              New thread
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7 shrink-0 rounded-md text-zinc-500 hover:bg-zinc-800/60"
              onClick={() => setSidebarOpen(false)}
            >
              <PanelLeftClose className="h-4 w-4" />
            </Button>
          </div>

          <div className="mt-3 flex items-center px-3 py-1.5 text-[11px] text-zinc-500">
            <span className="font-medium">Threads</span>
          </div>

          <div className="flex min-h-0 flex-1 flex-col overflow-auto px-2 pb-3">
            {groupedSessions.map(([repoName, repoSessions]) => (
              <div key={repoName} className="mb-1">
                <div className="flex items-center gap-2 px-1.5 py-1.5 text-[13px] text-zinc-400">
                  <Folder className="h-4 w-4 text-zinc-500" />
                  <span className="truncate font-medium">{repoName}</span>
                </div>
                {repoSessions.map((session) => {
                  const active = session.sessionId === selectedSessionId;
                  return (
                    <Link
                      key={session.sessionId}
                      href={toSessionPath(session.sessionId)}
                      className={cn(
                        "flex items-center justify-between rounded-md py-1.5 pl-8 pr-2 text-[13px] transition",
                        active
                          ? "bg-zinc-800/70 text-zinc-100"
                          : "text-zinc-300 hover:bg-zinc-800/45",
                      )}
                    >
                      <span className="min-w-0 truncate">{sessionTitle(session)}</span>
                      <span className="ml-2 shrink-0 text-[11px] text-zinc-500">{timeAgo(session.updatedAt)}</span>
                    </Link>
                  );
                })}
              </div>
            ))}
            {sessions.length === 0 ? <div className="px-1 py-2 text-xs text-zinc-500">No threads yet.</div> : null}
          </div>

          <Separator className="bg-zinc-800/80" />
          <div className="px-2 py-2">
            {user ? (
              <div className="space-y-1.5">
                <Link href="/settings" className="block">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-8 w-full justify-start gap-2.5 rounded-md px-2.5 text-[13px] text-zinc-400 hover:bg-zinc-800/60"
                  >
                    <Settings className="h-4 w-4" />
                    Settings
                  </Button>
                </Link>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-8 w-full justify-start gap-2.5 rounded-md px-2.5 text-[13px] text-zinc-500 hover:bg-zinc-800/60"
                  onClick={logout}
                >
                  <Lock className="h-4 w-4" />
                  Sign out
                </Button>
              </div>
            ) : (
              <a href="/auth/google/start" className="inline-flex w-full">
                <Button variant="secondary" size="sm" className="h-8 w-full rounded-md text-[13px]">
                  Sign in with Google
                </Button>
              </a>
            )}
          </div>
        </aside>

        <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-gradient-to-b from-[#111317] to-[#0d0f12]">
          {!user ? (
            <section className="flex min-h-0 flex-1 items-center px-8 py-8">
              <div className="mx-auto w-full max-w-3xl">
                <h1 className="text-4xl font-semibold tracking-tight md:text-5xl">Sign in to continue</h1>
                <p className="mt-3 max-w-2xl text-sm text-zinc-400 md:text-base">
                  Use your Google account to access shared Magical threads and stream Codex runs in realtime.
                </p>
                <div className="mt-6">
                  <a href="/auth/google/start">
                    <Button size="lg">Continue with Google</Button>
                  </a>
                </div>
              </div>
            </section>
          ) : !selectedSessionId ? (
            <section className="flex min-h-0 flex-1 items-center px-8 py-8">
              <div className="mx-auto w-full max-w-4xl">
                <h1 className="text-4xl font-semibold tracking-tight md:text-6xl">What should Codex build?</h1>
                <p className="mt-3 max-w-3xl text-sm text-zinc-400 md:text-base">
                  Start with one request. A new session opens immediately and begins streaming tool activity.
                </p>
                {runtime?.coordinationMode === "modal_native" ? (
                  <div className="mt-3 rounded-lg border border-zinc-800 bg-[#121419] px-3 py-2 text-xs text-zinc-300">
                    <div>
                      Latest snapshot:{" "}
                      {hasReadySnapshot
                        ? `${snapshotAgeLabel} (${snapshotCreatedLabel})`
                        : snapshotJob && (snapshotJob.status === "queued" || snapshotJob.status === "running")
                          ? `building (${snapshotJob.status})`
                          : "not ready"}
                    </div>
                    <div className="mt-1 text-zinc-500">
                      {hasReadySnapshot
                        ? "New sessions will restore from this snapshot and skip clone/install setup."
                        : "New sessions will cold start until a ready snapshot is available."}
                    </div>
                  </div>
                ) : null}
                <div
                  className="mt-6 rounded-[20px]"
                  style={{ border: "1px solid rgba(255,255,255,0.08)", background: "#17191f" }}
                >
                  <textarea
                    ref={homeInputRef}
                    style={{ fontSize: "16px", lineHeight: "1.6" }}
                    className="block w-full resize-none bg-transparent px-5 pb-4 pt-4 text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
                    placeholder="Build cloud-agent infrastructure with Google auth and shared threads..."
                    rows={3}
                    onKeyDown={(event) => {
                      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                        event.preventDefault();
                        void createSessionWithPrompt();
                      }
                    }}
                  />
                  <div className="flex items-center justify-between px-5 pb-3.5">
                    <div className="flex items-center" style={{ gap: "24px" }}>
                      <label className="relative inline-flex cursor-pointer items-center text-zinc-400" style={{ fontSize: "15px", gap: "6px" }}>
                        <select
                          value={selectedModel}
                          onChange={(event) => setSelectedModel(event.target.value)}
                          className="absolute inset-0 cursor-pointer opacity-0"
                        >
                          {MODEL_OPTIONS.map((m) => (
                            <option key={m} value={m}>{m}</option>
                          ))}
                        </select>
                        {selectedModel}
                        <ChevronDown className="h-4 w-4 text-zinc-500" />
                      </label>
                      <label className="relative inline-flex cursor-pointer items-center text-zinc-500" style={{ fontSize: "15px", gap: "6px" }}>
                        <select
                          value={selectedThinking}
                          onChange={(event) => setSelectedThinking(event.target.value as "low" | "medium" | "high" | "extra_high")}
                          className="absolute inset-0 cursor-pointer opacity-0"
                        >
                          {THINKING_OPTIONS.map((o) => (
                            <option key={o.value} value={o.value}>{o.label}</option>
                          ))}
                        </select>
                        {THINKING_OPTIONS.find((o) => o.value === selectedThinking)?.label || selectedThinking}
                        <ChevronDown className="h-4 w-4 text-zinc-600" />
                      </label>
                    </div>
                    <button
                      onClick={() => void createSessionWithPrompt()}
                      disabled={creating}
                      className="flex items-center justify-center rounded-full text-zinc-300 transition hover:brightness-125 disabled:opacity-40"
                      style={{ width: "36px", height: "36px", background: "rgba(255,255,255,0.1)" }}
                    >
                      {creating ? <Loader2 style={{ width: "18px", height: "18px" }} className="animate-spin" /> : <ArrowUp style={{ width: "18px", height: "18px" }} />}
                    </button>
                  </div>
                </div>
              </div>
            </section>
          ) : (
            <section className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <header className="border-b border-border/80 bg-[#101216] px-4 py-2.5">
                <div className="flex items-center justify-between gap-4">
                  <div className="flex min-w-0 items-center gap-2.5">
                    {!sidebarOpen ? (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 shrink-0 rounded-md text-zinc-500 hover:bg-zinc-800/60"
                        onClick={() => setSidebarOpen(true)}
                      >
                        <PanelLeftOpen className="h-4 w-4" />
                      </Button>
                    ) : null}
                    <div className="truncate text-[13.5px] font-semibold text-zinc-100">
                      {selectedSession ? sessionTitle(selectedSession) : "Session"}
                    </div>
                    <span className="truncate text-sm text-zinc-500">{selectedSession?.repoId || "agent-sandbox"}</span>
                  </div>

                  <div className="flex items-center gap-2">
                    <Link href="/settings">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 rounded-md border border-border/80 bg-[#11141a] text-zinc-300 hover:bg-zinc-800/60"
                      >
                        <Settings className="h-3.5 w-3.5" />
                      </Button>
                    </Link>
                    {diffStats.filesChanged > 0 ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 rounded-md border border-border/80 bg-[#11141a] px-2.5 text-xs text-zinc-300 hover:bg-zinc-800/60"
                        onClick={() => {
                          if (showChangesPanel) {
                            setShowChangesPanel(false);
                            return;
                          }
                          setShowReviewFileTree(false);
                          setReviewDiffMode("unified");
                          if (!selectedReviewedFileKey && reviewedFiles.length > 0) {
                            setSelectedReviewedFileKey(reviewedFiles[0].key);
                          }
                          setShowChangesPanel(true);
                        }}
                      >
                        <FileCode2 className="mr-1.5 h-3.5 w-3.5 text-zinc-500" />
                        <span className="text-emerald-400">+{diffStats.additions}</span>
                        <span className="mx-0.5 text-zinc-600">·</span>
                        <span className="text-red-400">-{diffStats.deletions}</span>
                      </Button>
                    ) : null}
                    <Button variant="secondary" size="sm" className="h-8 rounded-md" onClick={() => void interruptTurn()}>
                      Interrupt
                    </Button>
                    <Button variant="danger" size="sm" className="h-8 rounded-md" onClick={() => void terminateSession()}>
                      Terminate
                    </Button>
                  </div>
                </div>
              </header>

              <div className="flex min-h-0 flex-1 overflow-hidden">
              <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <div
                ref={timelineRef}
                className="min-h-0 flex-1 overflow-auto py-5"
                onScroll={(event) => {
                  const el = event.currentTarget;
                  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
                  setStickToBottom(nearBottom);
                }}
              >
                <div className="flex flex-col gap-2.5" style={{ paddingLeft: "10%", paddingRight: "10%" }}>
                {turnGroups.map((group) => {
                  const turnGroupExpanded = expandedTurnGroups.has(group.id);
                  const finalAssistantIndex = group.isActive
                    ? -1
                    : (() => {
                        for (let index = group.activityEntries.length - 1; index >= 0; index -= 1) {
                          if (group.activityEntries[index].kind === "assistant") {
                            return index;
                          }
                        }
                        return -1;
                      })();
                  const finalAssistantEntry =
                    finalAssistantIndex >= 0 ? (group.activityEntries[finalAssistantIndex] as AssistantEntry) : null;
                  const visibleActivityEntries = group.isActive
                    ? group.activityEntries
                    : group.activityEntries.filter((_, index) => index !== finalAssistantIndex);
                  const collapsibleEntries = visibleActivityEntries.filter((entry) => entry.kind !== "system");
                  const inlineSystemEntries = group.isActive
                    ? []
                    : visibleActivityEntries.filter((entry): entry is SystemEntry => entry.kind === "system");
                  const nonReasoningTools = collapsibleEntries.filter(
                    (entry): entry is ToolEntry => entry.kind === "tool" && entry.itemType !== "reasoning",
                  );
                  const collapsibleToolCount = collapsibleEntries.filter((entry) => entry.kind === "tool").length;
                  const hasAssistantProgress = collapsibleEntries.some((entry) => entry.kind === "assistant");
                  const showWorkedGroup =
                    !group.isActive &&
                    collapsibleEntries.length > 0 &&
                    ((nonReasoningTools.length > 0 || collapsibleToolCount > 1) || hasAssistantProgress);
                  const workedLabel =
                    group.durationMs !== null ? `Worked for ${formatDuration(group.durationMs)}` : "Worked";

                  return (
                    <div key={group.id} className="flex flex-col gap-2.5">
                      {/* User message */}
                      {group.userEntry ? (
                        <div className="ml-auto max-w-[min(760px,100%)]">
                          <div className="rounded-2xl border border-zinc-700/50 bg-[#1e2025] px-4 py-3 text-[13.5px] leading-relaxed text-zinc-100">
                            {group.userEntry.text}
                          </div>
                          <div className="mt-1 flex justify-end gap-2 text-[11px] text-zinc-500">
                            {group.userEntry.pending ? <span>sending</span> : null}
                            {group.userEntry.actorEmail ? <span>{group.userEntry.actorEmail.split("@")[0]}</span> : null}
                          </div>
                        </div>
                      ) : null}

                      {group.isActive ? (
                        group.activityEntries.length > 0 ? (
                          <div className="flex flex-col gap-2 py-1">
                            {group.activityEntries.map((entry) => (
                              <div key={entry.id} className={entry.kind === "assistant" ? "pt-1" : ""}>
                                {renderActivityEntry(entry)}
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="flex max-w-[min(920px,100%)] items-center gap-2 py-1 text-[12px] uppercase tracking-[0.14em] text-zinc-500">
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            thinking
                          </div>
                        )
                      ) : null}

                      {!group.isActive && showWorkedGroup ? (
                        <Collapsible
                          open={turnGroupExpanded}
                          onOpenChange={(open) => {
                            setExpandedTurnGroups((prev) => {
                              const next = new Set(prev);
                              if (open) next.add(group.id);
                              else next.delete(group.id);
                              return next;
                            });
                          }}
                        >
                          <CollapsibleTrigger asChild>
                            <button className="group flex w-full items-center gap-3 py-1">
                              <div className="h-px flex-1 bg-zinc-700/60" />
                              <span className="flex shrink-0 items-center gap-1.5 text-[13px] text-zinc-500 transition-colors group-hover:text-zinc-300">
                                {workedLabel}
                                <ChevronRight
                                  className={cn(
                                    "h-3.5 w-3.5 transition-transform duration-200",
                                    turnGroupExpanded ? "rotate-90" : "rotate-0",
                                  )}
                                />
                              </span>
                              <div className="h-px flex-1 bg-zinc-700/60" />
                            </button>
                          </CollapsibleTrigger>
                          <CollapsibleContent className="collapsible-animate overflow-hidden">
                            <div className="flex flex-col gap-2 py-2">
                              {collapsibleEntries.map((entry) => (
                                <div key={entry.id} className={entry.kind === "assistant" ? "pt-1" : ""}>
                                  {renderActivityEntry(entry)}
                                </div>
                              ))}
                            </div>
                          </CollapsibleContent>
                        </Collapsible>
                      ) : null}

                      {!group.isActive && !showWorkedGroup && collapsibleEntries.length > 0 ? (
                        <div className="flex flex-col gap-2 py-1">
                          {collapsibleEntries.map((entry) => (
                            <div key={entry.id} className={entry.kind === "assistant" ? "pt-1" : ""}>
                              {renderActivityEntry(entry)}
                            </div>
                          ))}
                        </div>
                      ) : null}

                      {!group.isActive
                        ? inlineSystemEntries.map((entry) => (
                            <div key={entry.id}>{renderActivityEntry(entry)}</div>
                          ))
                        : null}

                      {!group.isActive && finalAssistantEntry ? (
                        <div>{renderActivityEntry(finalAssistantEntry)}</div>
                      ) : null}
                    </div>
                  );
                })}

                {loadingSessionEvents && !bootPhase ? (
                  <div className="rounded-xl border border-border/80 bg-muted/30 px-4 py-3 text-sm text-zinc-400">
                    Restoring session output...
                  </div>
                ) : null}

                {turnGroups.length === 0 && !bootPhase && !loadingSessionEvents ? (
                  <div className="rounded-xl border border-border/80 bg-muted/30 px-4 py-3 text-sm text-zinc-400">
                    No output yet. Send a follow-up to start the run.
                  </div>
                ) : null}

                {bootPhase && turnGroups.length === 0 ? (
                  <div className="flex flex-col gap-3 py-2">
                    <div className="flex items-center gap-2.5 text-[13.5px] text-zinc-300">
                      <Loader2 className="h-4 w-4 animate-spin text-zinc-500" />
                      {bootPhase}
                    </div>
                  </div>
                ) : null}

                <div ref={timelineBottomRef} />
                </div>
              </div>

              <footer className="pb-3 pt-0" style={{ paddingLeft: "10%", paddingRight: "10%" }}>
                {diffStats.filesChanged > 0 ? (
                  <div className="mb-2 flex items-center justify-between rounded-lg px-3 py-2 text-xs" style={{ background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.06)" }}>
                    <span className="flex items-center gap-2 text-zinc-400">
                      <FileCode2 className="h-3.5 w-3.5 text-zinc-500" />
                      {diffStats.filesChanged} file{diffStats.filesChanged !== 1 ? "s" : ""} changed
                      {diffStats.additions > 0 ? <span className="text-emerald-400">+{diffStats.additions}</span> : null}
                      {diffStats.deletions > 0 ? <span className="text-red-400">-{diffStats.deletions}</span> : null}
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 rounded-md px-2 text-xs text-zinc-400 hover:bg-zinc-700/30 hover:text-zinc-200"
                      onClick={() => setShowChangesPanel((prev) => !prev)}
                    >
                      {showChangesPanel ? "Hide changes" : "Show changes"}
                      <ChevronDown className={cn("ml-1 h-3 w-3 transition-transform", showChangesPanel ? "rotate-180" : "rotate-0")} />
                    </Button>
                  </div>
                ) : null}
                <div
                  className="rounded-[16px]"
                  style={{ border: "1px solid rgba(255,255,255,0.08)", background: "#17191f" }}
                >
                  <textarea
                    ref={sessionInputRef}
                    style={{ fontSize: "14px", lineHeight: "1.5" }}
                    className="block w-full resize-none bg-transparent px-4 pb-3 pt-3 text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
                    placeholder="Ask for follow-up changes"
                    rows={1}
                    onKeyDown={(event) => {
                      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                        event.preventDefault();
                        void sendFollowup();
                      }
                    }}
                  />
                  <div className="flex items-center justify-between px-4 pb-2.5">
                    <div className="flex items-center" style={{ gap: "16px" }}>
                      <label className="relative inline-flex cursor-pointer items-center text-zinc-400" style={{ fontSize: "13px", gap: "4px" }}>
                        <select
                          value={selectedModel}
                          onChange={(event) => setSelectedModel(event.target.value)}
                          className="absolute inset-0 cursor-pointer opacity-0"
                        >
                          {MODEL_OPTIONS.map((m) => (
                            <option key={m} value={m}>{m}</option>
                          ))}
                        </select>
                        {selectedModel}
                        <ChevronDown style={{ width: "12px", height: "12px" }} className="text-zinc-500" />
                      </label>
                      <label className="relative inline-flex cursor-pointer items-center text-zinc-500" style={{ fontSize: "13px", gap: "4px" }}>
                        <select
                          value={selectedThinking}
                          onChange={(event) => setSelectedThinking(event.target.value as "low" | "medium" | "high" | "extra_high")}
                          className="absolute inset-0 cursor-pointer opacity-0"
                        >
                          {THINKING_OPTIONS.map((o) => (
                            <option key={o.value} value={o.value}>{o.label}</option>
                          ))}
                        </select>
                        {THINKING_OPTIONS.find((o) => o.value === selectedThinking)?.label || selectedThinking}
                        <ChevronDown style={{ width: "12px", height: "12px" }} className="text-zinc-600" />
                      </label>
                    </div>
                    {codexRunning ? (
                      <button
                        onClick={() => void interruptTurn()}
                        className="flex items-center justify-center rounded-full text-zinc-300 transition hover:brightness-125"
                        style={{ width: "32px", height: "32px", background: "rgba(255,255,255,0.1)" }}
                      >
                        <Square style={{ width: "14px", height: "14px" }} />
                      </button>
                    ) : (
                      <button
                        onClick={() => void sendFollowup()}
                        disabled={submitting}
                        className="flex items-center justify-center rounded-full text-zinc-300 transition hover:brightness-125 disabled:opacity-40"
                        style={{ width: "32px", height: "32px", background: "rgba(255,255,255,0.1)" }}
                      >
                        {submitting ? <Loader2 style={{ width: "14px", height: "14px" }} className="animate-spin" /> : <ArrowUp style={{ width: "14px", height: "14px" }} />}
                      </button>
                    )}
                  </div>
                </div>
                <div className="flex items-center justify-between px-1 text-zinc-500" style={{ marginTop: "8px", fontSize: "11px" }}>
                  <div className="flex items-center" style={{ gap: "12px" }}>
                    <span className="flex items-center" style={{ gap: "4px", color: "#e8853a" }}>
                      <Lock style={{ width: "12px", height: "12px" }} />
                      Full access
                      <ChevronDown style={{ width: "10px", height: "10px" }} />
                    </span>
                  </div>
                  <div className="flex items-center" style={{ gap: "12px" }}>
                    <span className="flex items-center" style={{ gap: "4px" }}>
                      <GitBranch style={{ width: "12px", height: "12px" }} />
                      {sessionGitBranch || "develop"}
                      <ChevronDown style={{ width: "10px", height: "10px" }} />
                    </span>
                    <span className="text-zinc-500" style={{ fontSize: "11px" }}>
                      {Math.min(100, Math.round((events.length / 200) * 100))}% context
                    </span>
                  </div>
                </div>
              </footer>
              </div>
              {showChangesPanel && reviewedFiles.length > 0 ? (
                <aside
                  className="relative border-l border-border/80 bg-[#111318]"
                  style={{
                    width: `${reviewPanelWidth}px`,
                    minWidth: `${REVIEW_PANEL_MIN_WIDTH}px`,
                    maxWidth: `${REVIEW_PANEL_MAX_WIDTH}px`,
                  }}
                >
                  <div
                    className="absolute left-0 top-0 h-full w-2 -translate-x-1/2 cursor-col-resize"
                    onPointerDown={(event) => {
                      event.preventDefault();
                      beginReviewPanelResize(event.clientX);
                    }}
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="Resize review panel"
                  />
                  <div className="flex h-full min-h-0 flex-col">
                    <div className="flex items-center justify-between gap-2 border-b border-border/80 px-4 py-2 text-xs text-zinc-300">
                      <span className="flex items-center gap-2">
                        <span>{diffStats.filesChanged} file{diffStats.filesChanged !== 1 ? "s" : ""}</span>
                        <span className="text-emerald-400">+{diffStats.additions}</span>
                        <span className="text-red-400">-{diffStats.deletions}</span>
                      </span>
                      <div className="inline-flex rounded-md border border-border/80 bg-[#0f1218] p-0.5">
                        <button
                          type="button"
                          className={cn(
                            "rounded px-2 py-1 text-[11px] transition",
                            reviewDiffMode === "split"
                              ? "bg-zinc-700/70 text-zinc-100"
                              : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200",
                          )}
                          onClick={() => setReviewDiffMode("split")}
                        >
                          Split
                        </button>
                        <button
                          type="button"
                          className={cn(
                            "rounded px-2 py-1 text-[11px] transition",
                            reviewDiffMode === "unified"
                              ? "bg-zinc-700/70 text-zinc-100"
                              : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200",
                          )}
                          onClick={() => setReviewDiffMode("unified")}
                        >
                          Integrated
                        </button>
                      </div>
                    </div>
                    <div
                      className={cn(
                        "grid min-h-0 flex-1",
                        showReviewFileTree ? "grid-cols-[200px_minmax(0,1fr)]" : "grid-cols-[minmax(0,1fr)]",
                      )}
                    >
                      {showReviewFileTree ? (
                        <div className="overflow-auto border-r border-border/80 p-2">
                          {reviewedFiles.map((file) => {
                            const active = selectedReviewedFile?.key === file.key;
                            return (
                              <button
                                key={file.key}
                                className={cn(
                                  "mb-1 flex w-full flex-col rounded-md border px-2.5 py-2 text-left transition",
                                  active
                                    ? "border-zinc-600 bg-zinc-800/70"
                                    : "border-transparent bg-transparent hover:border-zinc-700/60 hover:bg-zinc-800/45",
                                )}
                                onClick={() => setSelectedReviewedFileKey(file.key)}
                              >
                                <span className="truncate text-xs text-zinc-100">{stripWorkspacePrefix(file.path)}</span>
                                <span className="mt-1 text-[11px] text-zinc-500">
                                  <span className="text-emerald-400">+{file.additions}</span>
                                  <span className="mx-1">·</span>
                                  <span className="text-red-400">-{file.deletions}</span>
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      ) : null}
                      <div className="min-h-0 overflow-auto">
                        {showReviewFileTree ? (
                          selectedReviewedFile ? (
                            <div className="flex min-h-full flex-col">
                              <div className="flex items-center justify-between border-b border-border/80 px-4 py-3">
                                <div className="min-w-0">
                                  <div className="truncate text-sm font-medium text-zinc-100">{fileNameFromPath(selectedReviewedFile.path)}</div>
                                  <div className="truncate text-[11px] text-zinc-500">{stripWorkspacePrefix(selectedReviewedFile.path)}</div>
                                </div>
                                <div className="ml-3 shrink-0 text-xs">
                                  <span className="text-emerald-400">+{selectedReviewedFile.additions}</span>
                                  <span className="mx-1 text-zinc-600">/</span>
                                  <span className="text-red-400">-{selectedReviewedFile.deletions}</span>
                                </div>
                              </div>
                              {selectedReviewedFile.diff.trim() ? (
                                <div className="min-h-0 p-2 text-xs">
                                  <PatchDiff
                                    patch={selectedReviewedFile.diff}
                                    options={{
                                      diffStyle: reviewDiffMode,
                                      overflow: "wrap",
                                      disableLineNumbers: false,
                                      disableFileHeader: true,
                                      theme: "github-dark-default",
                                      themeType: "dark",
                                      expandUnchanged: false,
                                      expansionLineCount: 8,
                                      hunkSeparators: "line-info",
                                    }}
                                  />
                                </div>
                              ) : (
                                <div className="p-4 text-xs text-zinc-500">No diff payload available for this file yet.</div>
                              )}
                            </div>
                          ) : (
                            <div className="p-4 text-xs text-zinc-500">Select a file to review changes.</div>
                          )
                        ) : (
                          <div className="flex min-h-full flex-col gap-2 p-2">
                            {reviewedFiles.map((file) => {
                              const fileOpen = expandedReviewedFiles.has(file.key);
                              return (
                                <Collapsible
                                  key={file.key}
                                  open={fileOpen}
                                  onOpenChange={(open) => setReviewedFileExpanded(file.key, open)}
                                  className="overflow-hidden rounded-lg border border-border/80 bg-[#1a1d24]"
                                >
                                  <CollapsibleTrigger asChild>
                                    <button className="group flex w-full items-center justify-between px-3 py-2 text-left hover:bg-zinc-800/50">
                                      <div className="min-w-0 truncate text-sm font-medium text-zinc-100">
                                        {fileNameFromPath(file.path)}
                                      </div>
                                      <div className="ml-3 flex shrink-0 items-center gap-2 text-xs">
                                        <span className="text-emerald-400">+{file.additions}</span>
                                        <span className="text-zinc-600">/</span>
                                        <span className="text-red-400">-{file.deletions}</span>
                                        <ChevronRight
                                          className={cn(
                                            "h-4 w-4 text-zinc-500 transition-transform duration-200",
                                            fileOpen ? "rotate-90" : "rotate-0",
                                          )}
                                        />
                                      </div>
                                    </button>
                                  </CollapsibleTrigger>
                                  <CollapsibleContent className="collapsible-animate overflow-hidden border-t border-border/80">
                                    {file.diff.trim() ? (
                                      <div className="p-2 text-xs">
                                        <PatchDiff
                                          patch={file.diff}
                                          options={{
                                            diffStyle: reviewDiffMode,
                                            overflow: "wrap",
                                            disableLineNumbers: false,
                                            disableFileHeader: true,
                                            theme: "github-dark-default",
                                            themeType: "dark",
                                            expandUnchanged: false,
                                            expansionLineCount: 8,
                                            hunkSeparators: "line-info",
                                          }}
                                        />
                                      </div>
                                    ) : (
                                      <div className="p-4 text-xs text-zinc-500">No diff payload available for this file yet.</div>
                                    )}
                                  </CollapsibleContent>
                                </Collapsible>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </aside>
              ) : null}
              </div>
            </section>
          )}

          {error ? (
            <div className="mx-5 mb-4 rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-200">
              {error}
            </div>
          ) : null}
        </main>

      </div>
    </div>
  );
}
