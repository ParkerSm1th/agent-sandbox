import { z } from "zod";
import { sessionEventEnvelopeSchema } from "./events";

export const sessionStatusSchema = z.enum([
  "starting",
  "ready",
  "running",
  "interrupted",
  "failed",
  "terminated",
]);

export type SessionStatus = z.infer<typeof sessionStatusSchema>;

export const sessionScopeSchema = z.enum(["all", "mine"]);

export type SessionScope = z.infer<typeof sessionScopeSchema>;

export const sessionSummarySchema = z.object({
  sessionId: z.string(),
  title: z.string().nullable(),
  repoId: z.string(),
  status: sessionStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  createdByUserId: z.string(),
  createdByEmail: z.string().email(),
  lastActorUserId: z.string().nullable(),
  lastActorEmail: z.string().email().nullable(),
});

export type SessionSummary = z.infer<typeof sessionSummarySchema>;

export const listSessionsQuerySchema = z.object({
  scope: sessionScopeSchema.default("all"),
  status: sessionStatusSchema.optional(),
  cursor: z.string().optional(),
});

export const listSessionsResponseSchema = z.object({
  sessions: z.array(sessionSummarySchema),
  nextCursor: z.string().nullable(),
});

export type ListSessionsResponse = z.infer<typeof listSessionsResponseSchema>;

export const createSessionRequestSchema = z.object({
  repoId: z.string(),
  branch: z.string().default("main"),
  bootstrapCommand: z.string().optional(),
});

export const createSessionResponseSchema = z.object({
  session: sessionSummarySchema,
});

export const getSessionResponseSchema = z.object({
  session: sessionSummarySchema,
});

export const createTurnRequestSchema = z.object({
  input: z.string().min(1),
  model: z.string().min(1).optional(),
  reasoningEffort: z.enum(["low", "medium", "high"]).optional(),
});

export const mutateSessionResponseSchema = z.object({
  ok: z.boolean(),
  turnId: z.string().optional(),
});

export const sessionEventsResponseSchema = z.object({
  events: z.array(sessionEventEnvelopeSchema),
  nextAfterSeq: z.number().int().nonnegative().nullable(),
});

export type SessionEventsResponse = z.infer<typeof sessionEventsResponseSchema>;
