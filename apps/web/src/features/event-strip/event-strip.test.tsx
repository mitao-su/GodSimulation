// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";

import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { WorldViewSchema } from "@god-sim/protocol";

import { EventStrip } from "./event-strip";

afterEach(cleanup);

function decisionFailureView(retryable: boolean | null) {
  return WorldViewSchema.parse({
    schemaVersion: 1,
    revision: 2,
    worldId: "test-world",
    worldName: "Test World",
    worldVersion: 2,
    worldTick: 1,
    gameTime: { day: 1, hour: 8, minute: 0 },
    mode: "TECHNICALLY_BLOCKED",
    reviewRequired: true,
    pauseReason: null,
    map: { width: 1, height: 1, tileSize: 16, zones: [], tiles: [] },
    entities: [],
    agents: [
      {
        agentId: "alice",
        displayName: "Alice",
        headTask: { kind: "empty", label: null },
        bodyTask: { kind: "empty", label: null },
        bladderLevel: "comfortable",
        decisionStatus: "error",
        perceivedSummaries: [],
        memorySummaries: [],
      },
    ],
    pendingDecisions: [
      {
        requestId: "request-alice",
        agentId: "alice",
        status: "error",
        reason: "模型协议不匹配",
        proposalReason: null,
        headProposal: null,
        bodyProposal: null,
        error:
          retryable === null
            ? null
            : {
                id: "failure:model:request-alice",
                category: "model",
                message: "模型协议不匹配",
                requestId: "request-alice",
                retryable,
                occurredAtRealTime: "2026-08-31T00:00:00.000Z",
              },
      },
    ],
    recentEvents: [],
    technicalFailure: null,
  });
}

function renderStrip(view: ReturnType<typeof decisionFailureView>, onRetry: () => void) {
  render(
    <EventStrip
      view={view}
      commandPending={false}
      onRelease={vi.fn()}
      onRetry={onRetry}
      onRetryTechnicalFailure={vi.fn()}
    />,
  );
}

describe("event strip", () => {
  it("labels a committed movement fact", () => {
    const view = WorldViewSchema.parse({
      schemaVersion: 1, revision: 1, worldId: "test-world", worldName: "Test World",
      worldVersion: 1, worldTick: 2, gameTime: { day: 1, hour: 8, minute: 0 },
      mode: "RUNNING", reviewRequired: true, pauseReason: null,
      map: { width: 2, height: 1, tileSize: 16, zones: [], tiles: [] },
      entities: [], agents: [], pendingDecisions: [], technicalFailure: null,
      recentEvents: [{
        schemaVersion: 1, eventId: "event:test-world:1", worldId: "test-world",
        worldVersion: 1, worldTick: 2, sequence: 1, parentSequence: null,
        causationId: "operation-call:test:move:tick:2", correlationId: "operation-call:test:move",
        type: "agent_moved", agentId: "alice", callId: "operation-call:test:move",
        from: { x: 0, y: 0 }, to: { x: 1, y: 0 },
      }],
    });
    render(<EventStrip view={view} commandPending={false} onRelease={vi.fn()}
      onRetry={vi.fn()} onRetryTechnicalFailure={vi.fn()} />);
    expect(screen.getByText("角色移动")).toBeVisible();
  });

  it("labels a recorded perception event", () => {
    const view = WorldViewSchema.parse({
      schemaVersion: 1,
      revision: 1,
      worldId: "test-world",
      worldName: "Test World",
      worldVersion: 0,
      worldTick: 0,
      gameTime: { day: 1, hour: 8, minute: 0 },
      mode: "THINKING",
      reviewRequired: true,
      pauseReason: null,
      map: { width: 1, height: 1, tileSize: 16, zones: [], tiles: [] },
      entities: [],
      agents: [],
      pendingDecisions: [],
      recentEvents: [
        {
          schemaVersion: 1,
          eventId: "event:test-world:1",
          worldId: "test-world",
          worldVersion: 0,
          worldTick: 0,
          sequence: 1,
          parentSequence: null,
          causationId: "initial-perception:alice:memory:start",
          correlationId: "initial-perception:alice:memory:start",
          type: "perception_recorded",
          agentId: "alice",
          observationKind: "memory",
          summary: "Test memory",
          relatedEntityId: null,
        },
      ],
      technicalFailure: null,
    });

    render(
      <EventStrip
        view={view}
        commandPending={false}
        onRelease={vi.fn()}
        onRetry={vi.fn()}
        onRetryTechnicalFailure={vi.fn()}
      />,
    );

    expect(screen.getByText("角色记录感知")).toBeVisible();
  });

  it("labels an operation lifecycle event", () => {
    const view = WorldViewSchema.parse({
      schemaVersion: 1,
      revision: 2,
      worldId: "test-world",
      worldName: "Test World",
      worldVersion: 2,
      worldTick: 1,
      gameTime: { day: 1, hour: 8, minute: 0 },
      mode: "THINKING",
      reviewRequired: true,
      pauseReason: null,
      map: { width: 1, height: 1, tileSize: 16, zones: [], tiles: [] },
      entities: [],
      agents: [],
      pendingDecisions: [],
      recentEvents: [
        {
          schemaVersion: 1,
          eventId: "event:test-world:2",
          worldId: "test-world",
          worldVersion: 2,
          worldTick: 1,
          sequence: 2,
          parentSequence: 1,
          causationId: "operation-call:test:wait",
          correlationId: "operation-call:test:wait",
          type: "operation_terminated",
          agentId: "alice",
          callId: "operation-call:test:wait",
          operationId: "core.wait",
          outcome: "completed",
          reasonCode: "operation_completed",
        },
      ],
      technicalFailure: null,
    });

    render(
      <EventStrip
        view={view}
        commandPending={false}
        onRelease={vi.fn()}
        onRetry={vi.fn()}
        onRetryTechnicalFailure={vi.fn()}
      />,
    );

    expect(screen.getByText("任务已结束")).toBeVisible();
  });

  it("keeps the failure visible but offers no retry for a non-retryable decision error", () => {
    const onRetry = vi.fn();
    renderStrip(decisionFailureView(false), onRetry);

    expect(screen.getByRole("group", { name: "Alice 决策错误" })).toBeVisible();
    expect(screen.getByText("模型协议不匹配")).toBeVisible();
    expect(screen.queryByRole("button", { name: "重试 Alice 的决策" })).toBeNull();
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("offers a retry command for a retryable decision error", async () => {
    const onRetry = vi.fn();
    renderStrip(decisionFailureView(true), onRetry);

    await userEvent.click(screen.getByRole("button", { name: "重试 Alice 的决策" }));

    expect(onRetry).toHaveBeenCalledWith("request-alice");
  });

  it("keeps an error decision without failure detail visible and offers no retry", () => {
    const onRetry = vi.fn();
    renderStrip(decisionFailureView(null), onRetry);

    const failure = screen.getByRole("group", { name: "Alice 决策错误" });
    expect(within(failure).getByText("决策")).toBeVisible();
    expect(within(failure).getByText("决策失败")).toBeVisible();
    expect(screen.queryByRole("button", { name: "重试 Alice 的决策" })).toBeNull();
    expect(onRetry).not.toHaveBeenCalled();
  });
});
