export interface Env {
  DB: D1Database;
  SESSION_DO: DurableObjectNamespace;
  APP_BASE_URL: string;
  APP_SESSION_SECRET: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  GOOGLE_REDIRECT_URI: string;
  ALLOWED_EMAIL_DOMAIN?: string;
  SECRETS_MASTER_KEY?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  INTERNAL_API_TOKEN?: string;
  SANDBOX_API_BASE_URL?: string;
  SANDBOX_API_TOKEN?: string;
  SANDBOX_REQUEST_TIMEOUT_MS?: string;
  SANDBOX_TURN_IDLE_TIMEOUT_MS?: string;
  RUNTIME_COORDINATION_MODE?: "legacy" | "modal_native";
  DEFAULT_REPO_ID?: string;
  DEFAULT_REPO_FULL_NAME?: string;
  DEFAULT_REPO_BRANCH?: string;
}

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
  pictureUrl: string | null;
  createdAt: string;
  lastSeenAt: string;
}

export interface SessionRecord {
  sessionId: string;
  title: string | null;
  repoId: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  createdByUserId: string;
  createdByEmail: string;
  lastActorUserId: string | null;
  lastActorEmail: string | null;
}

export interface SessionCookiePayload {
  sid: string;
  uid: string;
  exp: number;
}
