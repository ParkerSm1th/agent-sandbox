import { z } from "zod";

export const sessionEventTypeSchema = z.enum([
  "session.created",
  "turn.started",
  "turn.phase",
  "turn.item.started",
  "turn.item.completed",
  "turn.output.delta",
  "turn.command.delta",
  "turn.file.delta",
  "turn.diff.updated",
  "turn.completed",
  "turn.interrupted",
  "session.terminated",
  "sandbox.error",
]);

export type SessionEventType = z.infer<typeof sessionEventTypeSchema>;

export const sessionEventEnvelopeSchema = z.object({
  seq: z.number().int().nonnegative(),
  ts: z.string(),
  sessionId: z.string(),
  turnId: z.string().optional(),
  type: sessionEventTypeSchema,
  actorUserId: z.string().optional(),
  actorEmail: z.string().email().optional(),
  data: z.record(z.any()),
});

export type SessionEventEnvelope = z.infer<typeof sessionEventEnvelopeSchema>;
