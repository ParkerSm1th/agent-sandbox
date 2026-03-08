import { Hono } from "hono";
import { z } from "zod";
import {
  createSessionRequestSchema,
  snapshotJobResponseSchema,
  snapshotRefreshResponseSchema,
  snapshotStatusResponseSchema,
  createTurnRequestSchema,
  listSessionsQuerySchema,
  sessionEventsResponseSchema,
} from "@magical/contracts";
import {
  buildGoogleAuthStart,
  csrfCookieName,
  exchangeGoogleCode,
  getCookieValue,
  oauthStateCookieName,
  oauthVerifierCookieName,
  resolveAuthContext,
  sessionCookieName,
  sessionTtlSeconds,
  signAppSessionToken,
  verifyGoogleIdToken,
} from "./lib/auth";
import { deleteCookie, parseCookies, serializeCookie } from "./lib/cookies";
import { encryptAesGcm, randomBase64Url } from "./lib/crypto";
import {
  createSnapshotFailure,
  createSnapshotJob,
  createSnapshotReady,
  createAuthSession,
  createSessionRecord,
  getInProgressSnapshotJob,
  getLatestSnapshotJob,
  getRepoById,
  getLatestSnapshot,
  getSnapshotJobById,
  getSessionById,
  insertAudit,
  listRepos,
  listSessions,
  markSnapshotJobCompleted,
  markSnapshotJobFailed,
  markSnapshotJobRunning,
  repoExists,
  revokeAuthSession,
  setSessionTitleIfMissing,
  upsertRepo,
  upsertRepoSecret,
  upsertUserFromGoogle,
} from "./lib/db";
import type { SnapshotJobRecord, SnapshotRecord } from "./lib/db";
import { isMutatingMethod, jsonError, parseJson } from "./lib/http";
import { SessionDurableObject } from "./session-do";
import type { Env } from "./types";

type AppEnv = {
  Bindings: Env;
  Variables: {
    auth:
      | {
          user: {
            id: string;
            email: string;
            name: string;
            pictureUrl: string | null;
            createdAt: string;
            lastSeenAt: string;
          };
          sessionId: string;
        }
      | null;
  };
};

const app = new Hono<AppEnv>();
const FALLBACK_DEFAULT_REPO_ID = "magical";
const FALLBACK_DEFAULT_REPO_FULL_NAME = "getmagical/magical";
const FALLBACK_DEFAULT_REPO_BRANCH = "develop";
const SANDBOX_SNAPSHOT_TIMEOUT_MS = 8_000;

async function fetchWithTimeout(target: URL, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(target, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function defaultRepoConfig(env: Env): { id: string; githubFullName: string; defaultBranch: string } {
  return {
    id: env.DEFAULT_REPO_ID || FALLBACK_DEFAULT_REPO_ID,
    githubFullName: env.DEFAULT_REPO_FULL_NAME || FALLBACK_DEFAULT_REPO_FULL_NAME,
    defaultBranch: env.DEFAULT_REPO_BRANCH || FALLBACK_DEFAULT_REPO_BRANCH,
  };
}

function runtimeCoordinationMode(env: Env): "legacy" | "modal_native" {
  if (env.RUNTIME_COORDINATION_MODE === "modal_native") {
    return "modal_native";
  }
  if (env.RUNTIME_COORDINATION_MODE === "legacy") {
    return "legacy";
  }
  // Default to modal-native whenever a sandbox runtime is configured.
  // This avoids accidental fallback to in-memory legacy coordination.
  return env.SANDBOX_API_BASE_URL ? "modal_native" : "legacy";
}

async function ensureDefaultRepo(db: D1Database, env: Env): Promise<{ id: string; githubFullName: string; defaultBranch: string }> {
  const defaults = defaultRepoConfig(env);
  await upsertRepo(db, defaults.id, defaults.githubFullName, defaults.defaultBranch);
  return defaults;
}

app.post("/api/v1/github/webhook", async (c) => {
  const signature = c.req.header("x-hub-signature-256");
  if (c.env.GITHUB_WEBHOOK_SECRET && !signature) {
    return jsonError(401, "UNAUTHORIZED", "Missing webhook signature.");
  }

  return c.json({ ok: true, received: true }, 202);
});

app.use("/auth/me", async (c, next) => {
  const auth = await resolveAuthContext(c.req.raw, c.env);
  if (!auth) {
    return jsonError(401, "UNAUTHENTICATED", "No valid auth session.");
  }
  c.set("auth", auth);
  await next();
});

app.use("/api/v1/*", async (c, next) => {
  const auth = await resolveAuthContext(c.req.raw, c.env);
  if (!auth) {
    return jsonError(401, "UNAUTHENTICATED", "No valid auth session.");
  }
  c.set("auth", auth);

  if (isMutatingMethod(c.req.method)) {
    const cookies = parseCookies(c.req.header("cookie") ?? null);
    const cookieCsrf = cookies[csrfCookieName()];
    const headerCsrf = c.req.header("x-csrf-token");

    if (!cookieCsrf || !headerCsrf || cookieCsrf !== headerCsrf) {
      return jsonError(403, "INVALID_CSRF", "CSRF token mismatch.");
    }
  }

  await next();
});

app.get("/health", (c) => c.json({ ok: true }));

app.get("/auth/google/start", async (c) => {
  const start = await buildGoogleAuthStart(c.env);

  const headers = new Headers();
  headers.set("location", start.redirectUrl);
  headers.append(
    "set-cookie",
    serializeCookie(oauthStateCookieName(), start.state, {
      path: "/auth",
      maxAge: 600,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    }),
  );
  headers.append(
    "set-cookie",
    serializeCookie(oauthVerifierCookieName(), start.verifier, {
      path: "/auth",
      maxAge: 600,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    }),
  );

  return new Response(null, { status: 302, headers });
});

app.get("/auth/google/callback", async (c) => {
  const missingConfig: string[] = [];
  if (!c.env.GOOGLE_CLIENT_ID) missingConfig.push("GOOGLE_CLIENT_ID");
  if (!c.env.GOOGLE_CLIENT_SECRET) missingConfig.push("GOOGLE_CLIENT_SECRET");
  if (!c.env.GOOGLE_REDIRECT_URI) missingConfig.push("GOOGLE_REDIRECT_URI");
  if (!c.env.APP_BASE_URL) missingConfig.push("APP_BASE_URL");
  if (!c.env.APP_SESSION_SECRET) missingConfig.push("APP_SESSION_SECRET");
  if (missingConfig.length > 0) {
    return jsonError(
      500,
      "INTERNAL_ERROR",
      `Missing required auth config: ${missingConfig.join(", ")}`,
    );
  }

  const code = c.req.query("code");
  const state = c.req.query("state");
  if (!code || !state) {
    return jsonError(400, "OAUTH_FAILED", "Missing code/state.");
  }

  const cookieState = getCookieValue(c.req.raw, oauthStateCookieName());
  const cookieVerifier = getCookieValue(c.req.raw, oauthVerifierCookieName());

  if (!cookieState || !cookieVerifier || cookieState !== state) {
    return jsonError(400, "OAUTH_FAILED", "Invalid OAuth state.");
  }

  let idToken: string;
  try {
    const tokenResponse = await exchangeGoogleCode(c.env, code, cookieVerifier);
    idToken = tokenResponse.id_token;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown token exchange error";
    return jsonError(401, "OAUTH_FAILED", `OAuth token exchange failed: ${message}`);
  }

  let identity;
  try {
    identity = await verifyGoogleIdToken(c.env, idToken);
  } catch (error) {
    if (error instanceof Error && error.message === "FORBIDDEN_DOMAIN") {
      return jsonError(403, "FORBIDDEN_DOMAIN", "Email domain is not allowed.");
    }
    return jsonError(401, "OAUTH_FAILED", "Invalid Google ID token.");
  }

  let user;
  try {
    user = await upsertUserFromGoogle(c.env.DB, identity);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown D1 error";
    if (message.includes("no such table")) {
      return jsonError(
        500,
        "INTERNAL_ERROR",
        "D1 schema is missing. Run infra/d1/migrations/001_init.sql against your bound D1 DB.",
      );
    }
    return jsonError(500, "INTERNAL_ERROR", `Failed to persist user: ${message}`);
  }

  const sessionId = randomBase64Url(24);
  const ttl = sessionTtlSeconds();
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const expiresAt = new Date(exp * 1000).toISOString();

  try {
    await createAuthSession(c.env.DB, sessionId, user.id, expiresAt);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown D1 error";
    if (message.includes("no such table")) {
      return jsonError(
        500,
        "INTERNAL_ERROR",
        "D1 schema is missing. Run infra/d1/migrations/001_init.sql against your bound D1 DB.",
      );
    }
    return jsonError(500, "INTERNAL_ERROR", `Failed to create auth session: ${message}`);
  }

  let token: string;
  try {
    token = await signAppSessionToken(c.env, {
      sid: sessionId,
      uid: user.id,
      exp,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown signing error";
    return jsonError(500, "INTERNAL_ERROR", `Failed to sign app session token: ${message}`);
  }
  const csrf = randomBase64Url(24);

  const headers = new Headers();
  headers.set("location", `${c.env.APP_BASE_URL}/`);
  headers.append(
    "set-cookie",
    serializeCookie(sessionCookieName(), token, {
      path: "/",
      maxAge: ttl,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    }),
  );
  headers.append(
    "set-cookie",
    serializeCookie(csrfCookieName(), csrf, {
      path: "/",
      maxAge: ttl,
      httpOnly: false,
      secure: true,
      sameSite: "Lax",
    }),
  );
  headers.append("set-cookie", deleteCookie(oauthStateCookieName(), "/auth"));
  headers.append("set-cookie", deleteCookie(oauthVerifierCookieName(), "/auth"));

  return new Response(null, { status: 302, headers });
});

app.get("/auth/me", async (c) => {
  const auth = c.get("auth");
  if (!auth) {
    return jsonError(401, "UNAUTHENTICATED", "No valid auth session.");
  }

  return c.json({
    user: auth.user,
  });
});

app.post("/auth/logout", async (c) => {
  const cookies = parseCookies(c.req.header("cookie") ?? null);
  const cookieCsrf = cookies[csrfCookieName()];
  const headerCsrf = c.req.header("x-csrf-token");
  if (!cookieCsrf || !headerCsrf || cookieCsrf !== headerCsrf) {
    return jsonError(403, "INVALID_CSRF", "CSRF token mismatch.");
  }

  const auth = await resolveAuthContext(c.req.raw, c.env);
  if (auth) {
    await revokeAuthSession(c.env.DB, auth.sessionId);
  }

  const headers = new Headers();
  headers.append("set-cookie", deleteCookie(sessionCookieName(), "/"));
  headers.append("set-cookie", `${csrfCookieName()}=; Max-Age=0; Path=/; Secure; SameSite=Lax`);

  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers,
  });
});

app.get("/api/v1/sessions", async (c) => {
  const auth = c.get("auth");
  if (!auth) {
    return jsonError(401, "UNAUTHENTICATED", "No valid auth session.");
  }

  const parsed = listSessionsQuerySchema.safeParse({
    scope: c.req.query("scope") ?? "all",
    status: c.req.query("status") ?? undefined,
    cursor: c.req.query("cursor") ?? undefined,
  });

  if (!parsed.success) {
    return jsonError(400, "BAD_REQUEST", parsed.error.message);
  }

  const result = await listSessions(
    c.env.DB,
    auth.user.id,
    parsed.data.scope,
    parsed.data.status,
    parsed.data.cursor,
  );

  return c.json({
    sessions: result.sessions,
    nextCursor: result.nextCursor,
  });
});

app.post("/api/v1/sessions", async (c) => {
  const auth = c.get("auth");
  if (!auth) {
    return jsonError(401, "UNAUTHENTICATED", "No valid auth session.");
  }

  const body = await parseJson(c.req.raw, createSessionRequestSchema);
  await ensureDefaultRepo(c.env.DB, c.env);
  const hasRepo = await repoExists(c.env.DB, body.repoId);
  if (!hasRepo) {
    return jsonError(404, "NOT_FOUND", "Repo not found.");
  }
  const repo = await getRepoById(c.env.DB, body.repoId);
  if (!repo) {
    return jsonError(404, "NOT_FOUND", "Repo not found.");
  }
  const sessionBranch =
    body.branch === "main" && repo.defaultBranch && repo.defaultBranch !== "main" ? repo.defaultBranch : body.branch;
  const sessionId = crypto.randomUUID();

  await createSessionRecord(c.env.DB, sessionId, body.repoId, auth.user.id);

  const doId = c.env.SESSION_DO.idFromName(sessionId);
  const stub = c.env.SESSION_DO.get(doId);
  await stub.fetch(
    new Request("https://session/init", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId,
        createdByUserId: auth.user.id,
        createdByEmail: auth.user.email,
        repoId: body.repoId,
        branch: sessionBranch,
        bootstrapCommand: body.bootstrapCommand ?? null,
      }),
    }),
  );

  await insertAudit(c.env.DB, sessionId, auth.user.id, auth.user.email, "session.create", {
    repoId: body.repoId,
    branch: sessionBranch,
  });

  const session = await getSessionById(c.env.DB, sessionId);
  return c.json({ session }, 201);
});

app.get("/api/v1/sessions/:sessionId", async (c) => {
  const session = await getSessionById(c.env.DB, c.req.param("sessionId"));
  if (!session) {
    return jsonError(404, "NOT_FOUND", "Session not found.");
  }
  return c.json({ session });
});

app.post("/api/v1/sessions/:sessionId/turns", async (c) => {
  const auth = c.get("auth");
  if (!auth) {
    return jsonError(401, "UNAUTHENTICATED", "No valid auth session.");
  }

  const sessionId = c.req.param("sessionId");
  const session = await getSessionById(c.env.DB, sessionId);
  if (!session) {
    return jsonError(404, "NOT_FOUND", "Session not found.");
  }

  if (session.status === "terminated") {
    return jsonError(409, "INVALID_STATE", "Session is terminated.");
  }

  const body = await parseJson(c.req.raw, createTurnRequestSchema);
  await setSessionTitleIfMissing(c.env.DB, sessionId, body.input);
  const turnId = crypto.randomUUID();
  const doId = c.env.SESSION_DO.idFromName(sessionId);
  const stub = c.env.SESSION_DO.get(doId);

  const commandResponse = await stub.fetch(
    new Request("https://session/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "turn.start",
        turnId,
        input: body.input,
        model: body.model,
        reasoningEffort: body.reasoningEffort,
        actorUserId: auth.user.id,
        actorEmail: auth.user.email,
      }),
    }),
  );

  if (!commandResponse.ok) {
    const payload = await commandResponse.text();
    return new Response(payload, { status: commandResponse.status, headers: { "content-type": "application/json" } });
  }

  await insertAudit(c.env.DB, sessionId, auth.user.id, auth.user.email, "turn.start", {
    turnId,
    model: body.model ?? null,
    reasoningEffort: body.reasoningEffort ?? null,
  });

  return c.json({ ok: true, turnId });
});

app.post("/api/v1/sessions/:sessionId/interrupt", async (c) => {
  const auth = c.get("auth");
  if (!auth) {
    return jsonError(401, "UNAUTHENTICATED", "No valid auth session.");
  }

  const sessionId = c.req.param("sessionId");
  const session = await getSessionById(c.env.DB, sessionId);
  if (!session) {
    return jsonError(404, "NOT_FOUND", "Session not found.");
  }

  const doId = c.env.SESSION_DO.idFromName(sessionId);
  const stub = c.env.SESSION_DO.get(doId);
  await stub.fetch(
    new Request("https://session/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "turn.interrupt",
        actorUserId: auth.user.id,
        actorEmail: auth.user.email,
      }),
    }),
  );

  await insertAudit(c.env.DB, sessionId, auth.user.id, auth.user.email, "turn.interrupt", {});
  return c.json({ ok: true });
});

app.post("/api/v1/sessions/:sessionId/terminate", async (c) => {
  const auth = c.get("auth");
  if (!auth) {
    return jsonError(401, "UNAUTHENTICATED", "No valid auth session.");
  }

  const sessionId = c.req.param("sessionId");
  const session = await getSessionById(c.env.DB, sessionId);
  if (!session) {
    return jsonError(404, "NOT_FOUND", "Session not found.");
  }

  const doId = c.env.SESSION_DO.idFromName(sessionId);
  const stub = c.env.SESSION_DO.get(doId);
  await stub.fetch(
    new Request("https://session/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "session.terminate",
        actorUserId: auth.user.id,
        actorEmail: auth.user.email,
      }),
    }),
  );

  await insertAudit(c.env.DB, sessionId, auth.user.id, auth.user.email, "session.terminate", {});
  await stopSandboxIfConfigured(c.env, sessionId);
  return c.json({ ok: true });
});

app.get("/api/v1/sessions/:sessionId/events", async (c) => {
  const sessionId = c.req.param("sessionId");
  const afterSeq = Number(c.req.query("afterSeq") ?? "0");
  const limit = Math.min(Number(c.req.query("limit") ?? "100"), 500);

  const doId = c.env.SESSION_DO.idFromName(sessionId);
  const stub = c.env.SESSION_DO.get(doId);
  const response = await stub.fetch(`https://session/events?afterSeq=${afterSeq}&limit=${limit}`);
  if (!response.ok) {
    return jsonError(500, "INTERNAL_ERROR", "Unable to fetch events.");
  }

  const json = await response.json();
  const validated = sessionEventsResponseSchema.safeParse(json);
  if (!validated.success) {
    return jsonError(500, "INTERNAL_ERROR", "Invalid events response.");
  }

  return c.json(validated.data);
});

app.get("/api/v1/sessions/:sessionId/file", async (c) => {
  const auth = c.get("auth");
  if (!auth) {
    return jsonError(401, "UNAUTHENTICATED", "No valid auth session.");
  }

  const sessionId = c.req.param("sessionId");
  const path = (c.req.query("path") || "").trim();
  const maxBytesRaw = Number(c.req.query("maxBytes") ?? "300000");
  const maxBytes = Number.isFinite(maxBytesRaw)
    ? Math.max(1024, Math.min(Math.floor(maxBytesRaw), 2_000_000))
    : 300_000;

  if (!path) {
    return jsonError(400, "BAD_REQUEST", "Missing required query param: path");
  }

  const session = await getSessionById(c.env.DB, sessionId);
  if (!session) {
    return jsonError(404, "NOT_FOUND", "Session not found.");
  }
  const mode = runtimeCoordinationMode(c.env);
  const repo = await getRepoById(c.env.DB, session.repoId);

  if (!c.env.SANDBOX_API_BASE_URL) {
    return jsonError(503, "SANDBOX_ERROR", "SANDBOX_API_BASE_URL is not configured.");
  }

  const headers = new Headers();
  if (c.env.SANDBOX_API_TOKEN) {
    headers.set("authorization", `Bearer ${c.env.SANDBOX_API_TOKEN}`);
  }

  const parseBodyDetail = (text: string): string => {
    if (!text) return "";
    try {
      const payload = JSON.parse(text) as unknown;
      if (payload && typeof payload === "object") {
        const asObj = payload as { detail?: unknown; message?: unknown; error?: unknown };
        if (typeof asObj.detail === "string" && asObj.detail.trim()) return asObj.detail;
        if (typeof asObj.message === "string" && asObj.message.trim()) return asObj.message;
        if (asObj.error && typeof asObj.error === "object") {
          const nested = asObj.error as { message?: unknown };
          if (typeof nested.message === "string" && nested.message.trim()) return nested.message;
        }
      }
    } catch {
      // body isn't JSON
    }
    return text;
  };

  const isSessionMissingError = (status: number, detail: string): boolean =>
    status === 404 && /session sandbox not found|session not found/i.test(detail);

  const makeReadRequest = async (endpoint: string): Promise<{ status: number; detail: string; bodyText: string }> => {
    const target = new URL(endpoint, c.env.SANDBOX_API_BASE_URL);
    target.searchParams.set("session_id", sessionId);
    target.searchParams.set("path", path);
    target.searchParams.set("max_bytes", String(maxBytes));
    const response = await fetch(target, {
      method: "GET",
      headers,
    });
    const bodyText = await response.text();
    const detail = parseBodyDetail(bodyText);
    return { status: response.status, detail, bodyText };
  };

  const ensureSessionRuntime = async (endpoint: "/orchestrator/session/ensure" | "/start"): Promise<{ ok: boolean; detail: string }> => {
    if (!repo) {
      return { ok: false, detail: "Repo not found for session." };
    }
    const ensureHeaders = new Headers({ "content-type": "application/json" });
    if (c.env.SANDBOX_API_TOKEN) {
      ensureHeaders.set("authorization", `Bearer ${c.env.SANDBOX_API_TOKEN}`);
    }
    const branch = repo.defaultBranch || c.env.DEFAULT_REPO_BRANCH || FALLBACK_DEFAULT_REPO_BRANCH;
    const githubFullName = repo.githubFullName || c.env.DEFAULT_REPO_FULL_NAME || FALLBACK_DEFAULT_REPO_FULL_NAME;
    const ensurePayload =
      endpoint === "/orchestrator/session/ensure"
        ? {
          session_id: sessionId,
          repo_id: session.repoId,
          branch,
          github_full_name: githubFullName,
          actor_user_id: auth.user.id,
          actor_email: auth.user.email,
        }
        : {
          session_id: sessionId,
          repo_id: session.repoId,
          branch,
          github_full_name: githubFullName,
          bootstrap_command: null,
        };
    const ensureResponse = await fetch(new URL(endpoint, c.env.SANDBOX_API_BASE_URL), {
      method: "POST",
      headers: ensureHeaders,
      body: JSON.stringify(ensurePayload),
    });
    const ensureText = await ensureResponse.text();
    return {
      ok: ensureResponse.ok,
      detail: parseBodyDetail(ensureText) || ensureResponse.statusText,
    };
  };

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const readWithEnsure = async (
    readEndpoint: "/orchestrator/session/file" | "/session/file",
    ensureEndpoint: "/orchestrator/session/ensure" | "/start",
  ): Promise<{ status: number; detail: string; bodyText: string }> => {
    // First read attempt (fast path when runtime is already present).
    let attempt = await makeReadRequest(readEndpoint);
    if (!isSessionMissingError(attempt.status, attempt.detail)) {
      return attempt;
    }

    // Ensure and retry.
    const ensuredFirst = await ensureSessionRuntime(ensureEndpoint);
    if (!ensuredFirst.ok) {
      return {
        status: 502,
        detail: `Failed to ensure session runtime: ${ensuredFirst.detail}`,
        bodyText: "",
      };
    }
    attempt = await makeReadRequest(readEndpoint);
    if (!isSessionMissingError(attempt.status, attempt.detail)) {
      return attempt;
    }

    // Second ensure+retry to handle eventual-consistency races in registry/bootstrap.
    await sleep(250);
    const ensuredSecond = await ensureSessionRuntime(ensureEndpoint);
    if (!ensuredSecond.ok) {
      return {
        status: 502,
        detail: `Failed to ensure session runtime: ${ensuredSecond.detail}`,
        bodyText: "",
      };
    }
    return makeReadRequest(readEndpoint);
  };

  let read = await readWithEnsure("/orchestrator/session/file", "/orchestrator/session/ensure");

  // Fallback path:
  // - always allowed as safety net if modal-native endpoint still reports missing session
  // - primary path for legacy coordination mode
  const shouldTryLegacyFallback =
    mode === "legacy" ||
    isSessionMissingError(read.status, read.detail) ||
    ((read.status === 404 || read.status === 400) && /not found|invalid/i.test(read.detail));

  if (shouldTryLegacyFallback) {
    const legacyRead = await readWithEnsure("/session/file", "/start");
    if (legacyRead.status < 400 || (legacyRead.status === 404 && /file not found/i.test(legacyRead.detail))) {
      read = legacyRead;
    }
  }

  if (read.status === 404) {
    const detail = read.detail || "File not found in session sandbox.";
    return jsonError(404, "NOT_FOUND", detail);
  }
  if (read.status === 400) {
    const detail = read.detail || "Invalid file path.";
    return jsonError(400, "BAD_REQUEST", detail);
  }
  if (read.status >= 400) {
    return jsonError(502, "SANDBOX_ERROR", read.detail || "Failed to read file from sandbox.");
  }

  let payload: unknown;
  try {
    payload = read.bodyText ? JSON.parse(read.bodyText) : {};
  } catch {
    return jsonError(502, "SANDBOX_ERROR", "Invalid file payload from sandbox.");
  }

  const schema = z.object({
    path: z.string(),
    content: z.string(),
    truncated: z.boolean().optional().default(false),
    size_bytes: z.number().int().nonnegative().optional().default(0),
  });
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    return jsonError(502, "SANDBOX_ERROR", "Invalid file payload from sandbox.");
  }

  return c.json(parsed.data);
});

app.get("/api/v1/sessions/:sessionId/stream", async (c) => {
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
    return jsonError(426, "UPGRADE_REQUIRED", "Expected websocket upgrade.");
  }

  const sessionId = c.req.param("sessionId");
  const doId = c.env.SESSION_DO.idFromName(sessionId);
  const stub = c.env.SESSION_DO.get(doId);

  return stub.fetch(new Request("https://session/connect", c.req.raw));
});

app.get("/api/v1/repos", async (c) => {
  await ensureDefaultRepo(c.env.DB, c.env);
  const repos = await listRepos(c.env.DB);
  return c.json({ repos });
});

app.get("/api/v1/runtime", async (c) => {
  const sandboxConfigured = Boolean(c.env.SANDBOX_API_BASE_URL);
  const mode = runtimeCoordinationMode(c.env);
  return c.json({
    executionMode: sandboxConfigured ? "sandbox-api" : "durable-object-simulated",
    sandboxConfigured,
    codexExecution: sandboxConfigured ? "external-bridge" : "simulated",
    coordinationMode: mode,
  });
});

app.get("/api/v1/runtime/snapshots", async (c) => {
  const repoId = c.env.DEFAULT_REPO_ID || FALLBACK_DEFAULT_REPO_ID;
  const branch = c.env.DEFAULT_REPO_BRANCH || FALLBACK_DEFAULT_REPO_BRANCH;
  await ensureDefaultRepo(c.env.DB, c.env);

  const [snapshot, inProgressJob, latestJob, sandboxLatest] = await Promise.all([
    getLatestSnapshot(c.env.DB, repoId, branch),
    getInProgressSnapshotJob(c.env.DB, repoId, branch),
    getLatestSnapshotJob(c.env.DB, repoId, branch),
    getSnapshotLatestFromSandboxIfConfigured(c.env),
  ]);

  const now = new Date().toISOString();
  const normalizeSnapshotSource = (source: string | null | undefined): "cron" | "manual" | "fallback" =>
    source === "manual" || source === "fallback" ? source : "cron";

  const sandboxBackedSnapshot: SnapshotRecord | null =
    sandboxLatest?.snapshot_id
      ? {
        id: sandboxLatest.job_id || `sandbox-${sandboxLatest.snapshot_id}`,
        repoId,
        branch,
        modalSnapshotId: sandboxLatest.snapshot_id,
        status: "ready",
        source: normalizeSnapshotSource(sandboxLatest.source),
        commitSha: sandboxLatest.commit_sha ?? null,
        buildDurationMs: typeof sandboxLatest.build_duration_ms === "number" ? sandboxLatest.build_duration_ms : null,
        errorMessage: null,
        createdByUserId: null,
        createdAt: sandboxLatest.created_at ?? now,
        updatedAt: sandboxLatest.created_at ?? now,
      }
      : null;
  const sandboxBackedLatestJob: SnapshotJobRecord | null =
    sandboxLatest?.job_id && ["failed", "building", "running", "completed", "queued"].includes(sandboxLatest.status)
      ? {
      id: sandboxLatest.job_id,
      repoId,
      branch,
      status:
        sandboxLatest.status === "building"
          ? "running"
          : (sandboxLatest.status as "queued" | "running" | "completed" | "failed"),
      source: (sandboxLatest.source === "manual" ? "manual" : "cron") as "manual" | "cron",
      requestedByUserId: null,
      startedAt: sandboxLatest.started_at,
      finishedAt: sandboxLatest.finished_at,
      errorMessage: sandboxLatest.error_message,
      createdAt: sandboxLatest.started_at ?? now,
      updatedAt: sandboxLatest.finished_at ?? now,
    }
      : null;

  let derivedLatestJob = latestJob;
  if (!derivedLatestJob) {
    derivedLatestJob = sandboxBackedLatestJob;
  } else if (sandboxBackedLatestJob) {
    const dbTs = Date.parse(derivedLatestJob.updatedAt || derivedLatestJob.createdAt || "");
    const sandboxTs = Date.parse(sandboxBackedLatestJob.updatedAt || sandboxBackedLatestJob.createdAt || "");
    const sandboxIsNewer = Number.isFinite(sandboxTs) && (!Number.isFinite(dbTs) || sandboxTs > dbTs);
    const sandboxIsActive = sandboxBackedLatestJob.status === "queued" || sandboxBackedLatestJob.status === "running";
    const sandboxIsFailed = sandboxBackedLatestJob.status === "failed";
    if (sandboxIsNewer || sandboxIsActive || sandboxIsFailed) {
      derivedLatestJob = sandboxBackedLatestJob;
    }
  }

  const effectiveInProgress = inProgressJob
    ?? (derivedLatestJob && (derivedLatestJob.status === "queued" || derivedLatestJob.status === "running")
      ? derivedLatestJob
      : null);

  let derivedSnapshot = snapshot;
  if (!derivedSnapshot) {
    derivedSnapshot = sandboxBackedSnapshot;
  } else if (sandboxBackedSnapshot) {
    const dbTs = Date.parse(derivedSnapshot.updatedAt || derivedSnapshot.createdAt || "");
    const sandboxTs = Date.parse(sandboxBackedSnapshot.updatedAt || sandboxBackedSnapshot.createdAt || "");
    const sandboxIsNewer = Number.isFinite(sandboxTs) && (!Number.isFinite(dbTs) || sandboxTs > dbTs);
    const dbIsReady = derivedSnapshot.status === "ready" && Boolean(derivedSnapshot.modalSnapshotId);
    if (!dbIsReady || sandboxIsNewer) {
      derivedSnapshot = sandboxBackedSnapshot;
    }
  }

  const ageSeconds = derivedSnapshot
    ? Math.max(0, Math.floor((Date.now() - Date.parse(derivedSnapshot.createdAt)) / 1000))
    : null;
  const payload = {
    snapshot: derivedSnapshot,
    inProgressJob: effectiveInProgress,
    latestJob: derivedLatestJob,
    ageSeconds,
  };
  const parsed = snapshotStatusResponseSchema.safeParse(payload);
  if (!parsed.success) {
    return jsonError(500, "INTERNAL_ERROR", "Invalid snapshot status payload.");
  }
  return c.json(parsed.data);
});

app.post("/api/v1/runtime/snapshots/refresh", async (c) => {
  const auth = c.get("auth");
  if (!auth) {
    return jsonError(401, "UNAUTHENTICATED", "No valid auth session.");
  }

  const repoId = c.env.DEFAULT_REPO_ID || FALLBACK_DEFAULT_REPO_ID;
  const branch = c.env.DEFAULT_REPO_BRANCH || FALLBACK_DEFAULT_REPO_BRANCH;
  await ensureDefaultRepo(c.env.DB, c.env);

  const inProgress = await getInProgressSnapshotJob(c.env.DB, repoId, branch);
  if (inProgress) {
    const parsed = snapshotRefreshResponseSchema.safeParse({ accepted: true, job: inProgress });
    if (!parsed.success) {
      return jsonError(500, "INTERNAL_ERROR", "Invalid snapshot refresh payload.");
    }
    return c.json(parsed.data, 202);
  }

  const job = await createSnapshotJob(c.env.DB, {
    id: crypto.randomUUID(),
    repoId,
    branch,
    source: "manual",
    requestedByUserId: auth.user.id,
  });

  try {
    await enqueueSnapshotRefreshIfConfigured(c.env, {
      jobId: job.id,
      repoId,
      branch,
      source: "manual",
      requestedByUserId: auth.user.id,
    });
  } catch (error) {
    await markSnapshotJobFailed(
      c.env.DB,
      job.id,
      error instanceof Error ? error.message : "Failed to enqueue snapshot refresh.",
    );
    return jsonError(500, "INTERNAL_ERROR", error instanceof Error ? error.message : "Failed to enqueue snapshot refresh.");
  }

  const fresh = await getSnapshotJobById(c.env.DB, job.id);
  if (!fresh) {
    return jsonError(500, "INTERNAL_ERROR", "Snapshot job row missing.");
  }
  const parsed = snapshotRefreshResponseSchema.safeParse({ accepted: true, job: fresh });
  if (!parsed.success) {
    return jsonError(500, "INTERNAL_ERROR", "Invalid snapshot refresh payload.");
  }
  return c.json(parsed.data, 202);
});

app.get("/api/v1/runtime/snapshots/jobs/:jobId", async (c) => {
  const repoId = c.env.DEFAULT_REPO_ID || FALLBACK_DEFAULT_REPO_ID;
  const branch = c.env.DEFAULT_REPO_BRANCH || FALLBACK_DEFAULT_REPO_BRANCH;
  const jobId = c.req.param("jobId");
  const job = (await getSnapshotJobById(c.env.DB, jobId)) ?? (await getSnapshotJobFromSandboxIfConfigured(c.env, jobId, repoId, branch));
  if (!job) {
    return jsonError(404, "NOT_FOUND", "Snapshot job not found.");
  }
  const parsed = snapshotJobResponseSchema.safeParse({ job });
  if (!parsed.success) {
    return jsonError(500, "INTERNAL_ERROR", "Invalid snapshot job payload.");
  }
  return c.json(parsed.data);
});

app.post("/api/v1/repos", async (c) => {
  const schema = z.object({
    id: z.string().min(1),
    githubFullName: z.string().min(1),
    defaultBranch: z.string().default("main"),
  });
  const payload = await parseJson(c.req.raw, schema);
  await upsertRepo(c.env.DB, payload.id, payload.githubFullName, payload.defaultBranch);
  return c.json({ ok: true }, 201);
});

app.post("/api/v1/repos/:repoId/secrets", async (c) => {
  const payloadSchema = z.object({
    keyName: z.literal("OPENAI_API_KEY"),
    value: z.string().min(1),
  });
  const payload = await parseJson(c.req.raw, payloadSchema);
  const exists = await repoExists(c.env.DB, c.req.param("repoId"));
  if (!exists) {
    return jsonError(404, "NOT_FOUND", "Repo not found.");
  }

  if (!c.env.SECRETS_MASTER_KEY) {
    return jsonError(500, "INTERNAL_ERROR", "SECRETS_MASTER_KEY is not configured.");
  }

  const encrypted = await encryptAesGcm(payload.value, c.env.SECRETS_MASTER_KEY);
  await upsertRepoSecret(
    c.env.DB,
    c.req.param("repoId"),
    payload.keyName,
    encrypted.ciphertextB64,
    encrypted.ivB64,
    "v1",
  );

  return c.json({ ok: true });
});

app.post("/internal/v1/sandbox/start", async (c) => {
  if (!isInternalAuthorized(c.req.raw, c.env)) {
    return jsonError(401, "UNAUTHORIZED", "Missing internal token.");
  }
  return c.json({ ok: true, status: "stubbed" });
});

app.post("/internal/v1/sandbox/stop", async (c) => {
  if (!isInternalAuthorized(c.req.raw, c.env)) {
    return jsonError(401, "UNAUTHORIZED", "Missing internal token.");
  }
  return c.json({ ok: true, status: "stubbed" });
});

app.post("/internal/v1/snapshot-jobs/:jobId/start", async (c) => {
  if (!isInternalAuthorized(c.req.raw, c.env)) {
    return jsonError(401, "UNAUTHORIZED", "Missing internal token.");
  }
  await markSnapshotJobRunning(c.env.DB, c.req.param("jobId"));
  return c.json({ ok: true });
});

app.post("/internal/v1/snapshot-jobs/upsert", async (c) => {
  if (!isInternalAuthorized(c.req.raw, c.env)) {
    return jsonError(401, "UNAUTHORIZED", "Missing internal token.");
  }
  const schema = z.object({
    id: z.string(),
    repoId: z.string(),
    branch: z.string(),
    source: z.enum(["cron", "manual"]),
    requestedByUserId: z.string().nullable().optional(),
  });
  const body = await parseJson(c.req.raw, schema);
  const existing = await getSnapshotJobById(c.env.DB, body.id);
  if (!existing) {
    await createSnapshotJob(c.env.DB, {
      id: body.id,
      repoId: body.repoId,
      branch: body.branch,
      source: body.source,
      requestedByUserId: body.requestedByUserId ?? null,
    });
  }
  return c.json({ ok: true });
});

app.post("/internal/v1/snapshot-jobs/:jobId/complete", async (c) => {
  if (!isInternalAuthorized(c.req.raw, c.env)) {
    return jsonError(401, "UNAUTHORIZED", "Missing internal token.");
  }
  await markSnapshotJobCompleted(c.env.DB, c.req.param("jobId"));
  return c.json({ ok: true });
});

app.post("/internal/v1/snapshot-jobs/:jobId/fail", async (c) => {
  if (!isInternalAuthorized(c.req.raw, c.env)) {
    return jsonError(401, "UNAUTHORIZED", "Missing internal token.");
  }
  const schema = z.object({ errorMessage: z.string().min(1) });
  const body = await parseJson(c.req.raw, schema);
  await markSnapshotJobFailed(c.env.DB, c.req.param("jobId"), body.errorMessage);
  return c.json({ ok: true });
});

app.post("/internal/v1/snapshots/ready", async (c) => {
  if (!isInternalAuthorized(c.req.raw, c.env)) {
    return jsonError(401, "UNAUTHORIZED", "Missing internal token.");
  }
  const schema = z.object({
    id: z.string(),
    repoId: z.string(),
    branch: z.string(),
    modalSnapshotId: z.string(),
    source: z.enum(["cron", "manual", "fallback"]),
    commitSha: z.string().nullable(),
    buildDurationMs: z.number().int().nullable(),
    createdByUserId: z.string().nullable().optional(),
  });
  const body = await parseJson(c.req.raw, schema);
  await createSnapshotReady(c.env.DB, {
    ...body,
    createdByUserId: body.createdByUserId ?? null,
  });
  return c.json({ ok: true });
});

app.post("/internal/v1/snapshots/fail", async (c) => {
  if (!isInternalAuthorized(c.req.raw, c.env)) {
    return jsonError(401, "UNAUTHORIZED", "Missing internal token.");
  }
  const schema = z.object({
    id: z.string(),
    repoId: z.string(),
    branch: z.string(),
    source: z.enum(["cron", "manual", "fallback"]),
    errorMessage: z.string().min(1),
    createdByUserId: z.string().nullable().optional(),
  });
  const body = await parseJson(c.req.raw, schema);
  await createSnapshotFailure(c.env.DB, {
    ...body,
    createdByUserId: body.createdByUserId ?? null,
  });
  return c.json({ ok: true });
});

app.onError((error) => {
  if (error instanceof z.ZodError) {
    return jsonError(400, "BAD_REQUEST", error.message);
  }

  const message = error instanceof Error ? error.message : "Unexpected error.";
  return jsonError(500, "INTERNAL_ERROR", message);
});

function isInternalAuthorized(request: Request, env: Env): boolean {
  if (!env.INTERNAL_API_TOKEN) {
    return false;
  }
  const authHeader = request.headers.get("authorization") ?? "";
  return authHeader === `Bearer ${env.INTERNAL_API_TOKEN}`;
}

async function startSandboxIfConfigured(
  env: Env,
  payload: {
    sessionId: string;
    repoId: string;
    branch: string;
    githubFullName: string;
    bootstrapCommand?: string;
  },
): Promise<void> {
  if (!env.SANDBOX_API_BASE_URL) {
    return;
  }

  const headers = new Headers({ "content-type": "application/json" });
  if (env.SANDBOX_API_TOKEN) {
    headers.set("authorization", `Bearer ${env.SANDBOX_API_TOKEN}`);
  }

  const response = await fetch(new URL("/start", env.SANDBOX_API_BASE_URL), {
    method: "POST",
    headers,
    body: JSON.stringify({
      session_id: payload.sessionId,
      repo_id: payload.repoId,
      branch: payload.branch,
      github_full_name: payload.githubFullName,
      bootstrap_command: payload.bootstrapCommand ?? null,
    }),
  });

  if (!response.ok) {
    const message = await response.text();
    throw new Error(`Sandbox start failed: ${message}`);
  }
}

async function stopSandboxIfConfigured(env: Env, sessionId: string): Promise<void> {
  if (!env.SANDBOX_API_BASE_URL) {
    return;
  }

  const headers = new Headers({ "content-type": "application/json" });
  if (env.SANDBOX_API_TOKEN) {
    headers.set("authorization", `Bearer ${env.SANDBOX_API_TOKEN}`);
  }

  await fetch(new URL("/stop", env.SANDBOX_API_BASE_URL), {
    method: "POST",
    headers,
    body: JSON.stringify({ session_id: sessionId }),
  });
}

async function getSnapshotJobFromSandboxIfConfigured(
  env: Env,
  jobId: string,
  repoId: string,
  branch: string,
): Promise<{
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
} | null> {
  if (!env.SANDBOX_API_BASE_URL) {
    return null;
  }
  const headers = new Headers();
  if (env.SANDBOX_API_TOKEN) {
    headers.set("authorization", `Bearer ${env.SANDBOX_API_TOKEN}`);
  }
  let response: Response;
  try {
    response = await fetchWithTimeout(
      new URL(`/orchestrator/snapshot/jobs/${encodeURIComponent(jobId)}`, env.SANDBOX_API_BASE_URL),
      {
        method: "GET",
        headers,
      },
      SANDBOX_SNAPSHOT_TIMEOUT_MS,
    );
  } catch {
    return null;
  }
  if (!response.ok) {
    return null;
  }
  const raw = await response.json();
  const schema = z.object({
    job_id: z.string(),
    status: z.enum(["queued", "running", "completed", "failed"]),
    source: z.enum(["cron", "manual"]).catch("cron"),
    error_message: z.string().nullable().optional(),
    started_at: z.string().nullable().optional(),
    finished_at: z.string().nullable().optional(),
  });
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return null;
  }
  const now = new Date().toISOString();
  return {
    id: parsed.data.job_id,
    repoId,
    branch,
    status: parsed.data.status,
    source: parsed.data.source,
    requestedByUserId: null,
    startedAt: parsed.data.started_at ?? null,
    finishedAt: parsed.data.finished_at ?? null,
    errorMessage: parsed.data.error_message ?? null,
    createdAt: parsed.data.started_at ?? now,
    updatedAt: parsed.data.finished_at ?? now,
  };
}

async function getSnapshotLatestFromSandboxIfConfigured(env: Env): Promise<{
  snapshot_id: string | null;
  status: string;
  created_at: string | null;
  source: string | null;
  build_duration_ms: number | null;
  commit_sha: string | null;
  in_progress: boolean;
  job_id: string | null;
  error_message: string | null;
  started_at: string | null;
  finished_at: string | null;
} | null> {
  if (!env.SANDBOX_API_BASE_URL) {
    return null;
  }
  const headers = new Headers();
  if (env.SANDBOX_API_TOKEN) {
    headers.set("authorization", `Bearer ${env.SANDBOX_API_TOKEN}`);
  }
  let response: Response;
  try {
    response = await fetchWithTimeout(
      new URL("/orchestrator/snapshot/latest", env.SANDBOX_API_BASE_URL),
      {
        method: "GET",
        headers,
      },
      SANDBOX_SNAPSHOT_TIMEOUT_MS,
    );
  } catch {
    return null;
  }
  if (!response.ok) {
    return null;
  }
  const raw = await response.json();
  const schema = z.object({
    snapshot_id: z.string().nullable().optional(),
    status: z.string(),
    created_at: z.string().nullable().optional(),
    source: z.string().nullable().optional(),
    build_duration_ms: z.number().nullable().optional(),
    commit_sha: z.string().nullable().optional(),
    in_progress: z.boolean().optional(),
    job_id: z.string().nullable().optional(),
    error_message: z.string().nullable().optional(),
    started_at: z.string().nullable().optional(),
    finished_at: z.string().nullable().optional(),
  });
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return null;
  }
  return {
    snapshot_id: parsed.data.snapshot_id ?? null,
    status: parsed.data.status,
    created_at: parsed.data.created_at ?? null,
    source: parsed.data.source ?? null,
    build_duration_ms: parsed.data.build_duration_ms ?? null,
    commit_sha: parsed.data.commit_sha ?? null,
    in_progress: Boolean(parsed.data.in_progress),
    job_id: parsed.data.job_id ?? null,
    error_message: parsed.data.error_message ?? null,
    started_at: parsed.data.started_at ?? null,
    finished_at: parsed.data.finished_at ?? null,
  };
}

async function enqueueSnapshotRefreshIfConfigured(
  env: Env,
  payload: {
    jobId: string;
    repoId: string;
    branch: string;
    source: "cron" | "manual";
    requestedByUserId: string | null;
  },
): Promise<void> {
  if (!env.SANDBOX_API_BASE_URL) {
    throw new Error("SANDBOX_API_BASE_URL is not configured.");
  }

  const headers = new Headers({ "content-type": "application/json" });
  if (env.SANDBOX_API_TOKEN) {
    headers.set("authorization", `Bearer ${env.SANDBOX_API_TOKEN}`);
  }

  let response: Response;
  try {
    response = await fetchWithTimeout(
      new URL("/orchestrator/snapshot/refresh", env.SANDBOX_API_BASE_URL),
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          job_id: payload.jobId,
          repo_id: payload.repoId,
          branch: payload.branch,
          source: payload.source,
          requested_by_user_id: payload.requestedByUserId,
        }),
      },
      SANDBOX_SNAPSHOT_TIMEOUT_MS,
    );
  } catch {
    throw new Error("Snapshot refresh enqueue timed out.");
  }

  if (!response.ok) {
    const message = await response.text();
    throw new Error(`Snapshot refresh enqueue failed: ${message || response.statusText}`);
  }
}

export default app;
export { SessionDurableObject };
