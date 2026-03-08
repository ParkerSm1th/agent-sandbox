import { z } from "zod";

export const snapshotStatusSchema = z.enum(["building", "ready", "failed", "superseded"]);
export const snapshotSourceSchema = z.enum(["cron", "manual", "fallback"]);
export const snapshotJobStatusSchema = z.enum(["queued", "running", "completed", "failed"]);

export const snapshotSummarySchema = z.object({
  id: z.string(),
  repoId: z.string(),
  branch: z.string(),
  modalSnapshotId: z.string(),
  status: snapshotStatusSchema,
  source: snapshotSourceSchema,
  commitSha: z.string().nullable(),
  buildDurationMs: z.number().int().nullable(),
  errorMessage: z.string().nullable(),
  createdByUserId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const snapshotJobSummarySchema = z.object({
  id: z.string(),
  repoId: z.string(),
  branch: z.string(),
  status: snapshotJobStatusSchema,
  source: z.enum(["cron", "manual"]),
  requestedByUserId: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const snapshotStatusResponseSchema = z.object({
  snapshot: snapshotSummarySchema.nullable(),
  inProgressJob: snapshotJobSummarySchema.nullable(),
  latestJob: snapshotJobSummarySchema.nullable().optional(),
  ageSeconds: z.number().int().nullable(),
});

export const snapshotRefreshResponseSchema = z.object({
  accepted: z.boolean(),
  job: snapshotJobSummarySchema,
});

export const snapshotJobResponseSchema = z.object({
  job: snapshotJobSummarySchema,
});

export type SnapshotSummary = z.infer<typeof snapshotSummarySchema>;
export type SnapshotJobSummary = z.infer<typeof snapshotJobSummarySchema>;
export type SnapshotStatusResponse = z.infer<typeof snapshotStatusResponseSchema>;
export type SnapshotRefreshResponse = z.infer<typeof snapshotRefreshResponseSchema>;
export type SnapshotJobResponse = z.infer<typeof snapshotJobResponseSchema>;
