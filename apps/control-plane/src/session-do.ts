import {
  sandboxBridgeCommandSchema,
  sessionEventEnvelopeSchema,
  type SessionEventEnvelope,
} from "@magical/contracts";
import type { Env } from "./types";

interface SessionState {
  sessionId: string;
  createdByUserId: string;
  createdByEmail: string;
  repoId?: string;
  branch?: string;
  bootstrapCommand?: string | null;
  status: string;
  activeTurnId: string | null;
  seq: number;
  sandboxAfterSeq: number;
}

interface SandboxRuntimeEvent {
  seq: number;
  ts: string;
  turn_id?: string | null;
  type: string;
  data: Record<string, unknown>;
}

interface SandboxEventsResponse {
  events: SandboxRuntimeEvent[];
  next_after_seq: number | null;
}

class SandboxRequestError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const META_KEY = "meta";
const EVENTS_KEY = "events";

function nowIso(): string {
  return new Date().toISOString();
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function parseSandboxErrorMessage(body: string): string {
  if (!body) {
    return "Sandbox request failed.";
  }
  try {
    const parsed = JSON.parse(body) as { detail?: unknown; message?: unknown };
    if (typeof parsed.detail === "string" && parsed.detail.trim()) {
      return parsed.detail;
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return parsed.message;
    }
  } catch {
    // ignore and use raw body
  }
  return body;
}

export class SessionDurableObject {
  private readonly state: DurableObjectState;
  private readonly env: Env;
  private sandboxPullInFlight: Promise<boolean> | null = null;
  private lastLazySandboxPullAtMs = 0;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/init" && request.method === "POST") {
      const payload = (await request.json()) as {
        sessionId: string;
        createdByUserId: string;
        createdByEmail: string;
        repoId?: string;
        branch?: string;
        bootstrapCommand?: string | null;
      };

      const existing = await this.getState();
      if (!existing) {
        const initial: SessionState = {
          sessionId: payload.sessionId,
          createdByUserId: payload.createdByUserId,
          createdByEmail: payload.createdByEmail,
          repoId: payload.repoId,
          branch: payload.branch,
          bootstrapCommand: payload.bootstrapCommand ?? null,
          status: "ready",
          activeTurnId: null,
          seq: 0,
          sandboxAfterSeq: 0,
        };
        await this.saveState(initial);
        await this.saveEvents([]);
        await this.appendEvent({
          sessionId: payload.sessionId,
          type: "session.created",
          data: {},
          actorUserId: payload.createdByUserId,
          actorEmail: payload.createdByEmail,
        });
      }

      return this.json({ ok: true });
    }

    if (path === "/command" && request.method === "POST") {
      const parsed = sandboxBridgeCommandSchema.safeParse(await request.json());
      if (!parsed.success) {
        return this.json({ error: "invalid command" }, 400);
      }

      const command = parsed.data;
      const sessionState = await this.getRequiredState();

      if (command.type === "turn.start") {
        if (sessionState.activeTurnId) {
          return this.json({ error: "INVALID_STATE", message: "A turn is already in progress." }, 409);
        }

        sessionState.activeTurnId = command.turnId;
        sessionState.status = "running";
        await this.saveState(sessionState);
        await this.updateSessionRowStatus("running", command.actorUserId);

        await this.appendEvent({
          sessionId: sessionState.sessionId,
          turnId: command.turnId,
          type: "turn.started",
          actorUserId: command.actorUserId,
          actorEmail: command.actorEmail,
          data: {
            input: command.input,
            model: command.model ?? null,
            reasoningEffort: command.reasoningEffort ?? null,
          },
        });

        await this.appendEvent({
          sessionId: sessionState.sessionId,
          turnId: command.turnId,
          type: "turn.phase",
          actorUserId: command.actorUserId,
          actorEmail: command.actorEmail,
          data: { phase: "running" },
        });

        if (this.hasSandboxRuntime()) {
          this.state.waitUntil(
            this.runSandboxTurn({
              sessionId: sessionState.sessionId,
              turnId: command.turnId,
              input: command.input,
              actorUserId: command.actorUserId,
              actorEmail: command.actorEmail,
              model: command.model,
              reasoningEffort: command.reasoningEffort,
            }),
          );
        } else {
          this.state.waitUntil(
            this.simulateTurn({
              sessionId: sessionState.sessionId,
              turnId: command.turnId,
              actorUserId: command.actorUserId,
              actorEmail: command.actorEmail,
              input: command.input,
            }),
          );
        }

        return this.json({ ok: true, turnId: command.turnId });
      }

      if (command.type === "turn.interrupt") {
        if (sessionState.activeTurnId) {
          await this.appendEvent({
            sessionId: sessionState.sessionId,
            turnId: sessionState.activeTurnId,
            type: "turn.interrupted",
            actorUserId: command.actorUserId,
            actorEmail: command.actorEmail,
            data: { reason: "user_request" },
          });

          if (this.hasSandboxRuntime()) {
            this.state.waitUntil(this.interruptSandboxTurn(sessionState.sessionId, sessionState.activeTurnId));
          }

          sessionState.activeTurnId = null;
        }

        sessionState.status = "interrupted";
        await this.saveState(sessionState);
        await this.updateSessionRowStatus("interrupted", command.actorUserId);
        return this.json({ ok: true });
      }

      if (command.type === "session.terminate") {
        sessionState.activeTurnId = null;
        sessionState.status = "terminated";
        await this.saveState(sessionState);
        await this.updateSessionRowStatus("terminated", command.actorUserId);
        await this.appendEvent({
          sessionId: sessionState.sessionId,
          type: "session.terminated",
          actorUserId: command.actorUserId,
          actorEmail: command.actorEmail,
          data: {},
        });
        return this.json({ ok: true });
      }

      return this.json({ error: "Unsupported command" }, 400);
    }

    if (path === "/events" && request.method === "GET") {
      if (this.hasSandboxRuntime()) {
        const current = await this.getState();
        if (current?.activeTurnId) {
          const now = Date.now();
          if (this.sandboxPullInFlight) {
            await this.sandboxPullInFlight.catch(() => {
              // best-effort
            });
          } else if (now - this.lastLazySandboxPullAtMs >= 250) {
            this.lastLazySandboxPullAtMs = now;
            await this.pullSandboxEventsOnce().catch(() => {
              // best-effort
            });
          }
        }
      }

      const afterSeq = Number(url.searchParams.get("afterSeq") ?? "0");
      const limit = Math.min(Number(url.searchParams.get("limit") ?? "100"), 500);
      const events = await this.getEventsAfter(afterSeq, limit);
      const nextAfterSeq = events.length > 0 ? events[events.length - 1].seq : null;
      return this.json({ events, nextAfterSeq });
    }

    if (path === "/connect" && request.method === "GET") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected websocket", { status: 426 });
      }

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      this.state.acceptWebSocket(server);
      server.send(
        JSON.stringify({
          type: "connected",
          ts: nowIso(),
        }),
      );

      return new Response(null, {
        status: 101,
        webSocket: client,
      });
    }

    if (path === "/meta" && request.method === "GET") {
      return this.json({ state: await this.getState() });
    }

    return new Response("Not found", { status: 404 });
  }

  webSocketMessage(webSocket: WebSocket, message: string | ArrayBuffer): void {
    if (typeof message === "string" && message === "ping") {
      webSocket.send("pong");
    }
  }

  webSocketClose(): void {
    // no-op
  }

  webSocketError(): void {
    // no-op
  }

  private hasSandboxRuntime(): boolean {
    return Boolean(this.env.SANDBOX_API_BASE_URL);
  }

  private isModalNative(): boolean {
    if (this.env.RUNTIME_COORDINATION_MODE === "modal_native") {
      return true;
    }
    if (this.env.RUNTIME_COORDINATION_MODE === "legacy") {
      return false;
    }
    // Default to modal-native whenever sandbox runtime is configured.
    return Boolean(this.env.SANDBOX_API_BASE_URL);
  }

  private async startSandboxTurn(
    sessionId: string,
    turnId: string,
    input: string,
    actorUserId: string,
    actorEmail: string,
    model?: string,
    reasoningEffort?: "low" | "medium" | "high",
  ): Promise<void> {
    const ensureEndpoint = this.isModalNative() ? "/orchestrator/session/ensure" : "/start";
    const turnEndpoint = this.isModalNative() ? "/orchestrator/turn/enqueue" : "/turn";

    const startStepId = await this.appendSandboxStepStarted(
      turnId,
      "Ensure sandbox session",
      `POST ${ensureEndpoint}`,
      "startup",
    );
    const ensurePayload = await this.getSandboxStartPayload(await this.getRequiredState());
    try {
      await this.awaitWithSandboxPolling(
        this.ensureSandboxSessionReady({
          ...ensurePayload,
          actor_user_id: actorUserId,
          actor_email: actorEmail,
        }),
      );
      await this.appendSandboxStepCompleted(
        turnId,
        startStepId,
        "Ensure sandbox session",
        `POST ${ensureEndpoint}`,
        "completed",
      );
    } catch (error) {
      await this.appendSandboxStepCompleted(
        turnId,
        startStepId,
        "Ensure sandbox session",
        `POST ${ensureEndpoint}`,
        "failed",
        error instanceof Error ? error.message : String(error),
      );
      throw error;
    }

    const turnStepId = await this.appendSandboxStepStarted(
      turnId,
      "Start turn in sandbox",
      `POST ${turnEndpoint}`,
      "runtime",
    );
    const turnPayload = this.isModalNative()
      ? {
          session_id: sessionId,
          turn_id: turnId,
          input,
          model: model ?? null,
          reasoning_effort: reasoningEffort ?? null,
          actor_user_id: actorUserId,
          actor_email: actorEmail,
        }
      : {
          session_id: sessionId,
          turn_id: turnId,
          input,
          model: model ?? null,
          reasoning_effort: reasoningEffort ?? null,
        };

    let response: Response;
    try {
      // Enqueue should return quickly; event streaming is handled by pollSandboxEventsUntilIdle().
      response = await this.callSandbox(turnEndpoint, {
        method: "POST",
        body: JSON.stringify(turnPayload),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isTimeout = /Sandbox request timed out/i.test(message);
      if (isTimeout && this.isModalNative()) {
        await this.appendSandboxStepCompleted(
          turnId,
          turnStepId,
          "Start turn in sandbox",
          `POST ${turnEndpoint}`,
          "completed",
          "Enqueue request timed out; continuing to wait for streamed runtime events.",
        );
        return;
      }
      throw error;
    }

    if (!response.ok) {
      const body = await response.text();
      await this.appendSandboxStepCompleted(
        turnId,
        turnStepId,
        "Start turn in sandbox",
        `POST ${turnEndpoint}`,
        "failed",
        parseSandboxErrorMessage(body),
      );
      throw new SandboxRequestError(response.status, parseSandboxErrorMessage(body));
    }
    await this.appendSandboxStepCompleted(
      turnId,
      turnStepId,
      "Start turn in sandbox",
      `POST ${turnEndpoint}`,
      "completed",
    );
  }

  private async appendSandboxStepStarted(
    turnId: string,
    title: string,
    command: string,
    lifecycle: "startup" | "runtime",
  ): Promise<string> {
    const itemId = `cp-step-${crypto.randomUUID()}`;
    await this.appendEvent({
      sessionId: (await this.getRequiredState()).sessionId,
      turnId,
      type: "turn.item.started",
      data: {
        itemType: "commandExecution",
        itemId,
        title,
        command,
        cwd: "control-plane",
        status: "running",
        lifecycle,
      },
    });
    return itemId;
  }

  private async appendSandboxStepCompleted(
    turnId: string,
    itemId: string,
    title: string,
    command: string,
    status: "completed" | "failed",
    message?: string,
  ): Promise<void> {
    if (message) {
      await this.appendEvent({
        sessionId: (await this.getRequiredState()).sessionId,
        turnId,
        type: "turn.command.delta",
        data: {
          itemId,
          text: `${message}\n`,
          stream: "stderr",
        },
      });
    }
    await this.appendEvent({
      sessionId: (await this.getRequiredState()).sessionId,
      turnId,
      type: "turn.item.completed",
      data: {
        itemType: "commandExecution",
        itemId,
        title,
        command,
        cwd: "control-plane",
        status,
        exitCode: status === "completed" ? 0 : 1,
        durationMs: 0,
      },
    });
  }

  private async awaitWithSandboxPolling<T>(task: Promise<T>): Promise<T> {
    let settled = false;
    let result: T | undefined;
    let failure: unknown;

    task
      .then((value) => {
        settled = true;
        result = value;
      })
      .catch((error) => {
        settled = true;
        failure = error;
      });

    while (!settled) {
      await this.pullSandboxEventsOnce().catch(() => {
        // startup polling is best-effort; command path handles terminal failures.
      });
      await this.sleep(450);
    }

    // One final flush to capture trailing startup lines.
    await this.pullSandboxEventsOnce().catch(() => {
      // best-effort
    });

    if (failure !== undefined) {
      throw failure;
    }

    return result as T;
  }

  private async runSandboxTurn(input: {
    sessionId: string;
    turnId: string;
    actorUserId: string;
    actorEmail: string;
    input: string;
    model?: string;
    reasoningEffort?: "low" | "medium" | "high";
  }): Promise<void> {
    try {
      await this.startSandboxTurn(
        input.sessionId,
        input.turnId,
        input.input,
        input.actorUserId,
        input.actorEmail,
        input.model,
        input.reasoningEffort,
      );
    } catch (error) {
      // Capture startup command/output events produced during /start even on failure.
      await this.pullSandboxEventsOnce().catch(() => {
        // best-effort; failure details are still emitted below
      });

      const message = error instanceof Error ? error.message : "sandbox turn start failed";
      const state = await this.getRequiredState();
      if (state.activeTurnId === input.turnId) {
        state.activeTurnId = null;
        state.status = "failed";
        await this.saveState(state);
      }
      await this.updateSessionRowStatus("failed", input.actorUserId);
      await this.appendEvent({
        sessionId: input.sessionId,
        turnId: input.turnId,
        type: "sandbox.error",
        actorUserId: input.actorUserId,
        actorEmail: input.actorEmail,
        data: { message },
      });
      return;
    }

    await this.pollSandboxEventsUntilIdle(input.turnId);
  }

  private async ensureSandboxSessionReady(startPayload: Record<string, unknown>): Promise<void> {
    const endpoint = this.isModalNative() ? "/orchestrator/session/ensure" : "/start";
    const response = await this.callSandbox(endpoint, {
      method: "POST",
      body: JSON.stringify(startPayload),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new SandboxRequestError(response.status, parseSandboxErrorMessage(body));
    }
  }

  private async getSandboxStartPayload(state: SessionState): Promise<{
    session_id: string;
    repo_id: string;
    branch: string;
    github_full_name: string;
    bootstrap_command: string | null;
  }> {
    if (state.repoId && state.branch) {
      const repo = await this.env.DB.prepare(
        `SELECT github_full_name AS githubFullName FROM repos WHERE id = ?`,
      )
        .bind(state.repoId)
        .first<{ githubFullName: string }>();
      const githubFullName = repo?.githubFullName ?? this.env.DEFAULT_REPO_FULL_NAME ?? "getmagical/magical";
      return {
        session_id: state.sessionId,
        repo_id: state.repoId,
        branch: state.branch,
        github_full_name: githubFullName,
        bootstrap_command: state.bootstrapCommand ?? null,
      };
    }

    const row = await this.env.DB.prepare(
      `SELECT s.repo_id AS repoId,
              COALESCE(r.default_branch, 'main') AS branch,
              COALESCE(r.github_full_name, ?) AS githubFullName
       FROM sessions s
       LEFT JOIN repos r ON r.id = s.repo_id
       WHERE s.session_id = ?`,
    )
      .bind(this.env.DEFAULT_REPO_FULL_NAME ?? "getmagical/magical", state.sessionId)
      .first<{ repoId: string; branch: string; githubFullName: string }>();

    if (!row?.repoId) {
      throw new Error("Unable to hydrate sandbox session: repo not found for session.");
    }

    state.repoId = row.repoId;
    state.branch = row.branch || "main";
    state.bootstrapCommand = state.bootstrapCommand ?? null;
    await this.saveState(state);

    return {
      session_id: state.sessionId,
      repo_id: state.repoId,
      branch: state.branch,
      github_full_name: row.githubFullName,
      bootstrap_command: state.bootstrapCommand,
    };
  }

  private async interruptSandboxTurn(sessionId: string, turnId: string): Promise<void> {
    try {
      const endpoint = this.isModalNative() ? "/orchestrator/turn/interrupt" : "/interrupt";
      await this.callSandbox(endpoint, {
        method: "POST",
        body: JSON.stringify({
          session_id: sessionId,
          turn_id: turnId,
        }),
      });
    } catch {
      // local state still reflects interruption; runtime cleanup is best-effort.
    }
  }

  private async pollSandboxEventsUntilIdle(turnId: string): Promise<void> {
    let failures = 0;
    let loops = 0;
    let lastProgressAt = Date.now();
    const idleTimeoutMs = this.getSandboxTurnIdleTimeoutMs();

    while (true) {
      loops += 1;
      if (loops > 7200) {
        await this.markSandboxFailed(turnId, "Timed out waiting for sandbox events.");
        return;
      }

      try {
        const hasNewEvents = await this.pullSandboxEventsOnce();
        failures = 0;
        if (hasNewEvents) {
          lastProgressAt = Date.now();
        } else if (Date.now() - lastProgressAt > idleTimeoutMs) {
          await this.markSandboxFailed(
            turnId,
            `Timed out waiting for streamed runtime events (${Math.round(idleTimeoutMs / 1000)}s idle).`,
          );
          return;
        }

        const state = await this.getRequiredState();
        if (state.status === "terminated" || state.activeTurnId === null) {
          return;
        }

        await this.sleep(hasNewEvents ? 220 : 800);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/Sandbox request timed out.*\/orchestrator\/events|Sandbox request timed out.*\/events/i.test(message)) {
          // Modal overload/latency on event poll is transient; keep turn alive and retry.
          failures = 0;
          await this.sleep(1_000);
          continue;
        }
        failures += 1;
        if (failures >= 3) {
          await this.markSandboxFailed(turnId, message);
          return;
        }
        await this.sleep(500);
      }
    }
  }

  private async markSandboxFailed(turnId: string, message: string): Promise<void> {
    const state = await this.getRequiredState();
    if (state.status === "terminated") {
      return;
    }
    state.activeTurnId = null;
    state.status = "failed";
    await this.saveState(state);
    await this.updateSessionRowStatus("failed");
    await this.appendEvent({
      sessionId: state.sessionId,
      turnId,
      type: "sandbox.error",
      data: { message },
    });
  }

  private async pullSandboxEventsOnce(): Promise<boolean> {
    if (this.sandboxPullInFlight) {
      return this.sandboxPullInFlight;
    }
    const task = this.pullSandboxEventsOnceInternal();
    this.sandboxPullInFlight = task;
    try {
      return await task;
    } finally {
      this.sandboxPullInFlight = null;
    }
  }

  private async pullSandboxEventsOnceInternal(): Promise<boolean> {
    const state = await this.getRequiredState();
    const eventsEndpoint = this.isModalNative() ? "/orchestrator/events" : "/events";
    const response = await this.callSandbox(
      `${eventsEndpoint}?session_id=${encodeURIComponent(state.sessionId)}&after_seq=${state.sandboxAfterSeq}&limit=200`,
      { method: "GET" },
    );

    if (!response.ok) {
      const text = await response.text();
      throw new SandboxRequestError(response.status, text || "sandbox /events failed");
    }

    const json = (await response.json()) as Partial<SandboxEventsResponse>;
    const events = Array.isArray(json.events) ? json.events : [];
    if (events.length === 0) {
      return false;
    }

    let changed = false;
    for (const runtimeEvent of events) {
      const current = await this.getRequiredState();
      if (runtimeEvent.seq <= current.sandboxAfterSeq) {
        continue;
      }
      current.sandboxAfterSeq = runtimeEvent.seq;
      await this.saveState(current);
      await this.handleSandboxRuntimeEvent(runtimeEvent);
      changed = true;
    }

    return changed;
  }

  private async handleSandboxRuntimeEvent(runtimeEvent: SandboxRuntimeEvent): Promise<void> {
    const type = runtimeEvent.type;
    const turnId = runtimeEvent.turn_id ?? undefined;
    const data = asRecord(runtimeEvent.data);
    const lifecycle = typeof data.lifecycle === "string" ? data.lifecycle : "";
    const isStartupLifecycle = lifecycle === "startup";
    const state = await this.getRequiredState();
    const normalizedTurnId = turnId ?? (isStartupLifecycle ? state.activeTurnId ?? undefined : undefined);

    if (type === "turn.started") {
      return;
    }

    if (type === "turn.phase" && data.phase === "running") {
      return;
    }

    if (turnId && state.activeTurnId && turnId !== state.activeTurnId && !isStartupLifecycle) {
      return;
    }

    if (
      type !== "turn.phase" &&
      type !== "turn.item.started" &&
      type !== "turn.item.completed" &&
      type !== "turn.output.delta" &&
      type !== "turn.command.delta" &&
      type !== "turn.file.delta" &&
      type !== "turn.diff.updated" &&
      type !== "turn.completed" &&
      type !== "turn.interrupted" &&
      type !== "sandbox.error"
    ) {
      await this.appendEvent({
        sessionId: state.sessionId,
        turnId: normalizedTurnId,
        type: "sandbox.error",
        data: { message: `Unsupported runtime event type: ${type}` },
      });
      return;
    }

    if (type === "turn.interrupted" && state.activeTurnId === null) {
      return;
    }

    if (type === "turn.completed" && state.activeTurnId === null) {
      return;
    }

    if (
      state.activeTurnId === null &&
      !isStartupLifecycle &&
      (type === "turn.phase" ||
        type === "turn.item.started" ||
        type === "turn.item.completed" ||
        type === "turn.output.delta" ||
        type === "turn.command.delta" ||
        type === "turn.file.delta" ||
        type === "turn.diff.updated")
    ) {
      return;
    }

    await this.appendEvent({
      sessionId: state.sessionId,
      turnId: normalizedTurnId,
      type,
      data,
    });

    if (type === "turn.interrupted") {
      state.activeTurnId = null;
      state.status = "interrupted";
      await this.saveState(state);
      await this.updateSessionRowStatus("interrupted");
      return;
    }

    if (type === "turn.completed") {
      state.activeTurnId = null;
      const completedStatus = String(data.status ?? "completed");
      if (completedStatus === "failed") {
        state.status = "failed";
        await this.saveState(state);
        await this.updateSessionRowStatus("failed");
      } else if (completedStatus === "interrupted") {
        state.status = "interrupted";
        await this.saveState(state);
        await this.updateSessionRowStatus("interrupted");
      } else {
        state.status = "ready";
        await this.saveState(state);
        await this.updateSessionRowStatus("ready");
      }
      return;
    }

    if (type === "sandbox.error" && data.willRetry !== true) {
      state.status = "failed";
      state.activeTurnId = null;
      await this.saveState(state);
      await this.updateSessionRowStatus("failed");
    }
  }

  private async callSandbox(pathAndQuery: string, init: RequestInit): Promise<Response> {
    const base = this.env.SANDBOX_API_BASE_URL;
    if (!base) {
      throw new Error("SANDBOX_API_BASE_URL is not configured.");
    }

    const headers = new Headers(init.headers ?? {});
    if (!headers.has("content-type") && init.method && init.method !== "GET") {
      headers.set("content-type", "application/json");
    }
    if (this.env.SANDBOX_API_TOKEN) {
      headers.set("authorization", `Bearer ${this.env.SANDBOX_API_TOKEN}`);
    }

    const target = new URL(pathAndQuery, base);
    const timeoutMs = this.getSandboxRequestTimeoutMs(target.pathname);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(target, {
        ...init,
        headers,
        signal: controller.signal,
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error(`Sandbox request timed out after ${timeoutMs}ms: ${target.pathname}`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private getSandboxRequestTimeoutMs(pathname?: string): number {
    if (pathname === "/orchestrator/turn/enqueue" || pathname === "/turn") {
      return 12_000;
    }
    if (pathname === "/orchestrator/events" || pathname === "/events") {
      return 12_000;
    }
    const raw = this.env.SANDBOX_REQUEST_TIMEOUT_MS;
    if (!raw) {
      return 60_000;
    }
    const parsed = Number.parseInt(String(raw), 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return 60_000;
    }
    return Math.max(3_000, parsed);
  }

  private getSandboxTurnIdleTimeoutMs(): number {
    const raw = this.env.SANDBOX_TURN_IDLE_TIMEOUT_MS;
    if (!raw) {
      return 180_000;
    }
    const parsed = Number.parseInt(String(raw), 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return 180_000;
    }
    return Math.max(15_000, parsed);
  }

  private async getState(): Promise<SessionState | null> {
    return (await this.state.storage.get<SessionState>(META_KEY)) ?? null;
  }

  private async getRequiredState(): Promise<SessionState> {
    const current = await this.getState();
    if (!current) {
      throw new Error("SessionDurableObject is not initialized");
    }
    return current;
  }

  private async saveState(meta: SessionState): Promise<void> {
    await this.state.storage.put(META_KEY, meta);
  }

  private async getEvents(): Promise<SessionEventEnvelope[]> {
    return (await this.state.storage.get<SessionEventEnvelope[]>(EVENTS_KEY)) ?? [];
  }

  private async saveEvents(events: SessionEventEnvelope[]): Promise<void> {
    await this.state.storage.put(EVENTS_KEY, events);
  }

  private async appendEvent(event: {
    sessionId: string;
    turnId?: string;
    type: string;
    actorUserId?: string;
    actorEmail?: string;
    data: Record<string, unknown>;
  }): Promise<void> {
    const meta = await this.getRequiredState();
    const events = await this.getEvents();
    meta.seq += 1;

    const envelope = sessionEventEnvelopeSchema.parse({
      seq: meta.seq,
      ts: nowIso(),
      sessionId: event.sessionId,
      turnId: event.turnId,
      type: event.type,
      actorUserId: event.actorUserId,
      actorEmail: event.actorEmail,
      data: event.data,
    });

    events.push(envelope);
    await this.saveState(meta);
    await this.saveEvents(events);
    this.broadcast(envelope);
  }

  private async getEventsAfter(afterSeq: number, limit: number): Promise<SessionEventEnvelope[]> {
    const events = await this.getEvents();
    return events.filter((e) => e.seq > afterSeq).slice(0, limit);
  }

  private broadcast(event: SessionEventEnvelope): void {
    const sockets = this.state.getWebSockets();
    const payload = JSON.stringify(event);
    for (const ws of sockets) {
      try {
        ws.send(payload);
      } catch {
        ws.close(1011, "send_failed");
      }
    }
  }

  private async updateSessionRowStatus(status: string, actorUserId?: string): Promise<void> {
    const state = await this.getRequiredState();
    const now = nowIso();

    if (actorUserId) {
      await this.env.DB.prepare(
        `UPDATE sessions
         SET status = ?,
             updated_at = ?,
             last_activity_at = ?,
             last_actor_user_id = ?
         WHERE session_id = ?`,
      )
        .bind(status, now, now, actorUserId, state.sessionId)
        .run();
      return;
    }

    await this.env.DB.prepare(
      `UPDATE sessions
       SET status = ?,
           updated_at = ?,
           last_activity_at = ?
       WHERE session_id = ?`,
    )
      .bind(status, now, now, state.sessionId)
      .run();
  }

  private async isTurnActive(turnId: string): Promise<boolean> {
    const state = await this.getRequiredState();
    return state.activeTurnId === turnId && state.status !== "terminated";
  }

  private async simulateTurn(input: {
    sessionId: string;
    turnId: string;
    actorUserId: string;
    actorEmail: string;
    input: string;
  }): Promise<void> {
    await this.sleep(450);
    if (!(await this.isTurnActive(input.turnId))) {
      return;
    }

    await this.appendEvent({
      sessionId: input.sessionId,
      turnId: input.turnId,
      type: "turn.phase",
      actorUserId: input.actorUserId,
      actorEmail: input.actorEmail,
      data: { phase: "thinking" },
    });

    await this.sleep(700);
    if (!(await this.isTurnActive(input.turnId))) {
      return;
    }

    await this.appendEvent({
      sessionId: input.sessionId,
      turnId: input.turnId,
      type: "turn.output.delta",
      actorUserId: input.actorUserId,
      actorEmail: input.actorEmail,
      data: {
        text:
          "Simulated Codex response. Set SANDBOX_API_BASE_URL to your running modal-sandbox service to use real execution.",
      },
    });

    await this.appendEvent({
      sessionId: input.sessionId,
      turnId: input.turnId,
      type: "turn.phase",
      actorUserId: input.actorUserId,
      actorEmail: input.actorEmail,
      data: { phase: "responding" },
    });

    await this.sleep(350);
    if (!(await this.isTurnActive(input.turnId))) {
      return;
    }

    await this.appendEvent({
      sessionId: input.sessionId,
      turnId: input.turnId,
      type: "turn.completed",
      actorUserId: input.actorUserId,
      actorEmail: input.actorEmail,
      data: { status: "completed" },
    });

    const state = await this.getRequiredState();
    if (state.activeTurnId === input.turnId) {
      state.activeTurnId = null;
      state.status = "ready";
      await this.saveState(state);
      await this.updateSessionRowStatus("ready", input.actorUserId);
    }
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private json(data: unknown, status = 200): Response {
    return new Response(JSON.stringify(data), {
      status,
      headers: {
        "content-type": "application/json",
      },
    });
  }
}
