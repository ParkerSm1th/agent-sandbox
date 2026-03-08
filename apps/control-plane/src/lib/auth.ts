import { createRemoteJWKSet, jwtVerify, SignJWT, type JWTPayload } from "jose";
import { parseCookies } from "./cookies";
import type { AuthenticatedUser, Env, SessionCookiePayload } from "../types";
import { getAuthSessionUser } from "./db";
import { randomBase64Url, sha256Base64Url } from "./crypto";

const GOOGLE_JWKS = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
const SESSION_COOKIE_NAME = "app_session";
const OAUTH_STATE_COOKIE = "oauth_state";
const OAUTH_VERIFIER_COOKIE = "oauth_verifier";
const CSRF_COOKIE_NAME = "csrf_token";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;

const encoder = new TextEncoder();

export interface GoogleAuthStart {
  redirectUrl: string;
  state: string;
  verifier: string;
}

interface GoogleTokenExchangeResponse {
  id_token: string;
}

interface GoogleIdTokenClaims extends JWTPayload {
  sub: string;
  email: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
}

export interface VerifiedGoogleIdentity {
  sub: string;
  email: string;
  name: string;
  pictureUrl: string | null;
}

export interface AuthContext {
  user: AuthenticatedUser;
  sessionId: string;
}

function sessionSecretKey(env: Env): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(env.APP_SESSION_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export function sessionCookieName(): string {
  return SESSION_COOKIE_NAME;
}

export function csrfCookieName(): string {
  return CSRF_COOKIE_NAME;
}

export function oauthStateCookieName(): string {
  return OAUTH_STATE_COOKIE;
}

export function oauthVerifierCookieName(): string {
  return OAUTH_VERIFIER_COOKIE;
}

export function sessionTtlSeconds(): number {
  return SESSION_TTL_SECONDS;
}

export async function buildGoogleAuthStart(env: Env): Promise<GoogleAuthStart> {
  const state = randomBase64Url(24);
  const verifier = randomBase64Url(48);
  const challenge = await sha256Base64Url(verifier);

  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", env.GOOGLE_CLIENT_ID);
  url.searchParams.set("redirect_uri", env.GOOGLE_REDIRECT_URI);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("access_type", "online");
  url.searchParams.set("prompt", "select_account");

  return {
    redirectUrl: url.toString(),
    state,
    verifier,
  };
}

export async function exchangeGoogleCode(
  env: Env,
  code: string,
  verifier: string,
): Promise<GoogleTokenExchangeResponse> {
  const form = new URLSearchParams();
  form.set("client_id", env.GOOGLE_CLIENT_ID);
  form.set("client_secret", env.GOOGLE_CLIENT_SECRET);
  form.set("code", code);
  form.set("code_verifier", verifier);
  form.set("grant_type", "authorization_code");
  form.set("redirect_uri", env.GOOGLE_REDIRECT_URI);

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
  });

  if (!response.ok) {
    const payload = await response.text();
    throw new Error(`Google token exchange failed: ${payload}`);
  }

  const data = (await response.json()) as Partial<GoogleTokenExchangeResponse>;

  if (!data.id_token) {
    throw new Error("Google token response missing id_token");
  }

  return data as GoogleTokenExchangeResponse;
}

export async function verifyGoogleIdToken(env: Env, idToken: string): Promise<VerifiedGoogleIdentity> {
  const verified = await jwtVerify(idToken, GOOGLE_JWKS, {
    issuer: ["https://accounts.google.com", "accounts.google.com"],
    audience: env.GOOGLE_CLIENT_ID,
  });

  const payload = verified.payload as GoogleIdTokenClaims;

  if (!payload.sub || !payload.email) {
    throw new Error("Google ID token missing required claims");
  }

  if (!payload.email_verified) {
    throw new Error("Google email is not verified");
  }

  const allowedDomain = (env.ALLOWED_EMAIL_DOMAIN ?? "magical.com").toLowerCase();
  const emailDomain = payload.email.split("@")[1]?.toLowerCase() ?? "";
  if (emailDomain !== allowedDomain) {
    throw new Error("FORBIDDEN_DOMAIN");
  }

  return {
    sub: payload.sub,
    email: payload.email,
    name: payload.name ?? payload.email,
    pictureUrl: payload.picture ?? null,
  };
}

export async function signAppSessionToken(env: Env, payload: SessionCookiePayload): Promise<string> {
  const key = await sessionSecretKey(env);
  return new SignJWT({ sid: payload.sid, uid: payload.uid })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime(payload.exp)
    .sign(key);
}

export async function verifyAppSessionToken(env: Env, token: string): Promise<SessionCookiePayload | null> {
  try {
    const key = await sessionSecretKey(env);
    const verified = await jwtVerify(token, key, { algorithms: ["HS256"] });
    const sid = String(verified.payload.sid ?? "");
    const uid = String(verified.payload.uid ?? "");
    const exp = Number(verified.payload.exp ?? 0);

    if (!sid || !uid || !exp) {
      return null;
    }

    return { sid, uid, exp };
  } catch {
    return null;
  }
}

export function getCookieValue(request: Request, name: string): string | null {
  const cookies = parseCookies(request.headers.get("cookie"));
  return cookies[name] ?? null;
}

export async function resolveAuthContext(request: Request, env: Env): Promise<AuthContext | null> {
  const sessionToken = getCookieValue(request, SESSION_COOKIE_NAME);
  if (!sessionToken) {
    return null;
  }

  const tokenPayload = await verifyAppSessionToken(env, sessionToken);
  if (!tokenPayload) {
    return null;
  }

  const user = await getAuthSessionUser(env.DB, tokenPayload.sid, tokenPayload.uid);
  if (!user) {
    return null;
  }

  return {
    user,
    sessionId: tokenPayload.sid,
  };
}
