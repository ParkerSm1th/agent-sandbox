import { z } from "zod";

export const authErrorCodeSchema = z.enum([
  "UNAUTHENTICATED",
  "INVALID_SESSION",
  "FORBIDDEN_DOMAIN",
  "OAUTH_FAILED",
]);

export type AuthErrorCode = z.infer<typeof authErrorCodeSchema>;

export const authUserSchema = z.object({
  id: z.string(),
  email: z.string().email(),
  name: z.string(),
  pictureUrl: z.string().url().nullable(),
  createdAt: z.string(),
  lastSeenAt: z.string(),
});

export type AuthUser = z.infer<typeof authUserSchema>;

export const authMeResponseSchema = z.object({
  user: authUserSchema,
});

export type AuthMeResponse = z.infer<typeof authMeResponseSchema>;
