import { z } from "zod";

export const sandboxStartRequestSchema = z.object({
  sessionId: z.string(),
  repoId: z.string(),
  branch: z.string(),
  githubFullName: z.string().optional(),
  bootstrapCommand: z.string().optional(),
});

export const sandboxStopRequestSchema = z.object({
  sessionId: z.string(),
});

export const orchestratorSessionEnsureRequestSchema = z.object({
  sessionId: z.string(),
  repoId: z.string(),
  branch: z.string(),
  githubFullName: z.string().optional(),
  bootstrapCommand: z.string().optional().nullable(),
  actorUserId: z.string(),
  actorEmail: z.string().email(),
});

export const orchestratorTurnEnqueueRequestSchema = z.object({
  sessionId: z.string(),
  turnId: z.string(),
  input: z.string(),
  model: z.string().optional().nullable(),
  reasoningEffort: z.enum(["low", "medium", "high"]).optional().nullable(),
  actorUserId: z.string(),
  actorEmail: z.string().email(),
});

export const orchestratorSnapshotRefreshRequestSchema = z.object({
  jobId: z.string(),
  repoId: z.string(),
  branch: z.string(),
  source: z.enum(["cron", "manual"]),
  requestedByUserId: z.string().optional().nullable(),
});

export const sandboxBridgeCommandSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("turn.start"),
    turnId: z.string(),
    input: z.string(),
    model: z.string().optional(),
    reasoningEffort: z.enum(["low", "medium", "high"]).optional(),
    actorUserId: z.string(),
    actorEmail: z.string().email(),
  }),
  z.object({
    type: z.literal("turn.interrupt"),
    actorUserId: z.string(),
    actorEmail: z.string().email(),
  }),
  z.object({
    type: z.literal("session.terminate"),
    actorUserId: z.string(),
    actorEmail: z.string().email(),
  }),
]);

export type SandboxBridgeCommand = z.infer<typeof sandboxBridgeCommandSchema>;
