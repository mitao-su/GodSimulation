import Fastify from "fastify";

import { describe, expect, it } from "vitest";

import { WorldViewSchema, type WorldCommand, type WorldView } from "@god-sim/protocol";

import { registerHttpRoutes } from "./http-routes";
import type { SessionClientPort } from "../sessions/session-coordinator";

function worldView(): WorldView {
  return WorldViewSchema.parse({
    schemaVersion: 1,
    revision: 1,
    worldId: "starter-world",
    worldName: "Starter Home",
    worldVersion: 1,
    worldTick: 0,
    gameTime: { day: 1, hour: 8, minute: 0 },
    mode: "THINKING",
    reviewRequired: true,
    pauseReason: { code: "initial_goal", message: "Choose", agentIds: [] },
    map: { width: 18, height: 12, tileSize: 16, zones: [], tiles: [] },
    entities: [],
    agents: [],
    pendingDecisions: [],
    recentEvents: [],
    technicalFailure: null,
  });
}

function fakeSession(view: WorldView | null): {
  session: SessionClientPort;
  sent: WorldCommand[];
} {
  const sent: WorldCommand[] = [];
  const session: SessionClientPort = {
    getView: () => view,
    subscribe: () => () => undefined,
    async sendCommand(command) {
      sent.push(command);
    },
  };
  return { session, sent };
}

function command(): WorldCommand {
  return {
    schemaVersion: 1,
    commandId: "command:http:1" as never,
    worldId: "starter-world" as never,
    expectedWorldVersion: 1,
    issuedAtRealTime: "2026-08-31T00:00:00.000Z",
    type: "stop_session",
  };
}

describe("HTTP routes", () => {
  it("reports world not ready until a view exists", async () => {
    const { session } = fakeSession(null);
    const app = Fastify();
    registerHttpRoutes(app, session);
    try {
      await app.ready();
      const health = await app.inject({ method: "GET", url: "/api/health" });
      expect(health.statusCode).toBe(200);
      expect(health.json()).toEqual({ status: "ok", worldReady: false });

      const world = await app.inject({ method: "GET", url: "/api/world" });
      expect(world.statusCode).toBe(503);
      expect(world.json()).toEqual({ error: "world_not_ready" });
    } finally {
      await app.close();
    }
  });

  it("rejects an invalid command before forwarding it", async () => {
    const { session, sent } = fakeSession(worldView());
    const app = Fastify();
    registerHttpRoutes(app, session);
    try {
      await app.ready();
      const rejected = await app.inject({
        method: "POST",
        url: "/api/commands",
        payload: { type: "invent_goal" },
      });
      expect(rejected.statusCode).toBe(400);
      expect(sent).toEqual([]);

      const accepted = await app.inject({
        method: "POST",
        url: "/api/commands",
        payload: command(),
      });
      expect(accepted.statusCode).toBe(202);
      expect(accepted.json()).toEqual({ accepted: true, commandId: "command:http:1" });
      expect(sent).toEqual([command()]);
    } finally {
      await app.close();
    }
  });
});
