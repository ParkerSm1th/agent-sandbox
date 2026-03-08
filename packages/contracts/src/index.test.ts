import { describe, expect, it } from "vitest";
import { authErrorCodeSchema, sessionEventEnvelopeSchema, sessionSummarySchema } from "./index";

describe("contracts", () => {
  it("validates known auth error codes", () => {
    expect(authErrorCodeSchema.parse("UNAUTHENTICATED")).toBe("UNAUTHENTICATED");
  });

  it("validates session summary actor fields", () => {
    const parsed = sessionSummarySchema.parse({
      sessionId: "s1",
      repoId: "r1",
      status: "ready",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      createdByUserId: "u1",
      createdByEmail: "owner@magical.com",
      lastActorUserId: "u2",
      lastActorEmail: "actor@magical.com",
    });

    expect(parsed.lastActorEmail).toBe("actor@magical.com");
  });

  it("accepts actor metadata on event envelope", () => {
    const event = sessionEventEnvelopeSchema.parse({
      seq: 1,
      ts: new Date().toISOString(),
      sessionId: "s1",
      type: "turn.started",
      actorUserId: "u1",
      actorEmail: "user@magical.com",
      data: {},
    });

    expect(event.actorUserId).toBe("u1");
  });
});
