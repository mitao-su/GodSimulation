// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";

import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WorldViewSchema, type WorldCommand, type WorldView } from "@god-sim/protocol";

import { App } from "./app";
import type { WorldClientPort } from "../transport/world-client";

vi.mock("../features/world-map/world-map", () => ({
  WorldMap: () => <div aria-label="世界地图" />,
}));

function view(
  mode: WorldView["mode"],
  decisionStatus: "pending" | "ready" | "error",
): WorldView {
  const failure =
    decisionStatus === "error"
      ? {
          id: "failure:model:request-alice",
          category: "model" as const,
          message: "模型暂时不可用",
          requestId: "request-alice",
          retryable: true,
          occurredAtRealTime: "2026-08-31T00:00:00.000Z",
        }
      : null;
  return WorldViewSchema.parse({
    schemaVersion: 1,
    revision: 1,
    worldId: "starter-world",
    worldName: "Starter Home",
    worldVersion: 3,
    worldTick: 12,
    gameTime: { day: 1, hour: 8, minute: 1 },
    mode,
    reviewRequired: true,
    pauseReason: {
      code: "perceived_goal_conflict",
      message: "Alice 看见冰箱正在被 Bob 使用",
      agentIds: ["alice"],
    },
    map: { width: 18, height: 12, tileSize: 16, zones: [], tiles: [] },
    entities: [
      {
        entityId: "alice",
        kind: "agent",
        displayName: "Alice",
        resourceId: "starter-agents.modern-pixel.alice",
        position: { x: 2, y: 3 },
        facing: "east",
        renderLayer: 30,
        status: "thinking",
      },
    ],
    agents: [
      {
        agentId: "alice",
        displayName: "Alice",
        headTask: { kind: "empty", label: null },
        bodyTask: {
          kind: "operation",
          callId: "operation-call:alice:body",
          operationId: "object.home.refrigerator.use",
          label: "使用冰箱",
          duration: { kind: "fixed", totalTicks: 10 },
          progressTicks: 3,
        },
        bladderLevel: "comfortable",
        decisionStatus: decisionStatus === "error" ? "error" : decisionStatus === "ready" ? "ready" : "thinking",
        perceivedSummaries: ["Wall", "Wall"],
        memorySummaries: ["冰箱在厨房", "冰箱在厨房"],
      },
    ],
    pendingDecisions: [
      {
        requestId: "request-alice",
        agentId: "alice",
        status: decisionStatus,
        reason: "看见目标被占用，需要重新决定",
        proposalReason: decisionStatus === "ready" ? "先等待" : null,
        headProposal:
          decisionStatus === "ready"
            ? { kind: "continue", label: "Continue current HEAD task" }
            : null,
        bodyProposal:
          decisionStatus === "ready"
            ? {
                kind: "replace",
                task: {
                  kind: "operation",
                  operationId: "core.wait",
                  arguments: { durationTicks: 10 },
                },
              }
            : null,
        error: failure,
      },
    ],
    recentEvents: [],
    technicalFailure: failure,
  });
}

function persistenceFailureView(): WorldView {
  return WorldViewSchema.parse({
    ...view("THINKING", "pending"),
    revision: 2,
    mode: "TECHNICALLY_BLOCKED",
    pauseReason: {
      code: "technical_failure",
      message: "disk unavailable",
      agentIds: [],
    },
    technicalFailure: {
      id: "failure:persistence:1",
      category: "persistence",
      message: "disk unavailable",
      retryable: true,
      occurredAtRealTime: "2026-08-31T00:00:00.000Z",
    },
  });
}

class FakeWorldClient implements WorldClientPort {
  readonly sentCommands: WorldCommand[] = [];
  readonly #view: WorldView;
  #errorListener: ((message: string) => void) | null = null;
  #viewListener: ((view: WorldView) => void) | null = null;
  #sendError: string | null = null;

  constructor(initialView: WorldView) {
    this.#view = initialView;
  }

  subscribe(listener: (view: WorldView) => void): () => void {
    this.#viewListener = listener;
    listener(this.#view);
    return () => {
      this.#viewListener = null;
    };
  }

  subscribeErrors(listener: (message: string) => void): () => void {
    this.#errorListener = listener;
    return () => {
      this.#errorListener = null;
    };
  }

  emitError(message: string): void {
    this.#errorListener?.(message);
  }

  emitView(nextView: WorldView): void {
    this.#viewListener?.(nextView);
  }

  failCommands(message: string): void {
    this.#sendError = message;
  }

  async send(command: WorldCommand): Promise<void> {
    this.sentCommands.push(command);
    if (this.#sendError) throw new Error(this.#sendError);
  }

  connect(): void {}

  disconnect(): void {}
}

describe("director workbench", () => {
  beforeEach(() => {
    vi.stubGlobal("crypto", { randomUUID: () => "00000000-0000-4000-8000-000000000001" });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows the thinking reason and disables release before decisions are ready", () => {
    render(<App client={new FakeWorldClient(view("THINKING", "pending"))} />);

    expect(screen.getByText("角色思考中")).toBeVisible();
    expect(screen.getByText("Alice 看见冰箱正在被 Bob 使用")).toBeVisible();
    expect(screen.getByRole("button", { name: "放行世界" })).toBeDisabled();
  });

  it("shows the Tick-derived calendar time instead of the raw Tick", () => {
    render(<App client={new FakeWorldClient(view("THINKING", "pending"))} />);

    expect(screen.getByText("第 1 天 08:01")).toBeVisible();
    expect(screen.queryByText("12")).not.toBeInTheDocument();
  });

  it.each([
    ["RUNNING", "lucide-play"],
    ["THINKING", "lucide-brain-circuit"],
    ["READY_FOR_RELEASE", "lucide-hourglass"],
    ["TECHNICALLY_BLOCKED", "lucide-octagon-alert"],
  ] as const)("shows the %s mode icon instead of a pause icon", (mode, iconClass) => {
    render(<App client={new FakeWorldClient(view(mode, "pending"))} />);

    expect(document.querySelector(".world-mode svg")).toHaveClass(iconClass);
  });

  it("sends a release command when every decision is ready", async () => {
    const client = new FakeWorldClient(view("READY_FOR_RELEASE", "ready"));
    render(<App client={client} />);

    await userEvent.click(screen.getByRole("button", { name: "放行世界" }));

    expect(client.sentCommands).toContainEqual(
      expect.objectContaining({
        type: "release_execution",
        worldId: "starter-world",
        expectedWorldVersion: 3,
      }),
    );
  });

  it("shows each accepted HEAD and BODY proposal before release", () => {
    render(<App client={new FakeWorldClient(view("READY_FOR_RELEASE", "ready"))} />);

    const proposals = screen.getByLabelText("角色决策提案");
    expect(within(proposals).getByText("HEAD")).toBeVisible();
    expect(within(proposals).getByText("Continue current HEAD task")).toBeVisible();
    expect(within(proposals).getByText("BODY")).toBeVisible();
    expect(within(proposals).getByText(/core\.wait/)).toBeVisible();
  });

  it("changes review mode through a protocol command", async () => {
    const client = new FakeWorldClient(view("THINKING", "pending"));
    render(<App client={client} />);

    await userEvent.click(screen.getByRole("checkbox", { name: "决策审查" }));

    expect(client.sentCommands).toContainEqual(
      expect.objectContaining({ type: "set_review_mode", enabled: false }),
    );
  });

  it("renders repeated perception summaries without duplicate key errors", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(<App client={new FakeWorldClient(view("THINKING", "pending"))} />);

    await userEvent.click(screen.getByRole("tab", { name: "感知" }));

    expect(screen.getAllByText("Wall")).toHaveLength(2);
    expect(
      consoleError.mock.calls.filter(([message]) => String(message).includes("same key")),
    ).toEqual([]);
  });

  it("renders repeated memory summaries without duplicate key errors", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(<App client={new FakeWorldClient(view("THINKING", "pending"))} />);

    await userEvent.click(screen.getByRole("tab", { name: "记忆" }));

    expect(screen.getAllByText("冰箱在厨房")).toHaveLength(2);
    expect(
      consoleError.mock.calls.filter(([message]) => String(message).includes("same key")),
    ).toEqual([]);
  });

  it("shows separate head and body tasks in the agent inspector", async () => {
    render(<App client={new FakeWorldClient(view("THINKING", "pending"))} />);

    await userEvent.click(screen.getByRole("button", { name: /Alice/ }));

    expect(screen.getByText("头部任务")).toBeVisible();
    expect(screen.getByText("身体任务")).toBeVisible();
    expect(screen.getAllByText("使用冰箱").length).toBeGreaterThan(0);
  });

  it("retries only the failed decision request", async () => {
    const client = new FakeWorldClient(view("TECHNICALLY_BLOCKED", "error"));
    render(<App client={client} />);

    expect(screen.getByText("模型暂时不可用")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "重试 Alice 的决策" }));

    expect(client.sentCommands).toContainEqual(
      expect.objectContaining({ type: "retry_decision", requestId: "request-alice" }),
    );
  });

  it("shows actionable identity for a failed decision", () => {
    render(<App client={new FakeWorldClient(view("TECHNICALLY_BLOCKED", "error"))} />);

    const failure = screen.getByRole("group", { name: "Alice 决策错误" });
    expect(within(failure).getByText("Alice")).toBeVisible();
    expect(within(failure).getByText("模型")).toBeVisible();
    expect(within(failure).getByText("request-alice")).toBeVisible();
    expect(within(failure).getByText("模型暂时不可用")).toBeVisible();
  });

  it("surfaces a transport protocol mismatch instead of showing a stale world silently", () => {
    const client = new FakeWorldClient(view("THINKING", "pending"));
    render(<App client={client} />);

    act(() => client.emitError("世界视图协议不匹配"));

    expect(screen.getByRole("alert")).toHaveTextContent("世界视图协议不匹配");
  });

  it("marks the retained world as stale while the transport is failing", () => {
    const client = new FakeWorldClient(view("THINKING", "pending"));
    render(<App client={client} />);

    expect(document.querySelector(".world-stage")).not.toHaveAttribute("data-stale");

    act(() => client.emitError("世界视图协议不匹配"));

    expect(document.querySelector(".world-stage")).toHaveAttribute("data-stale", "true");
    expect(screen.getByRole("status")).toHaveTextContent("视图可能已过期");
  });

  it("clears the stale marking once a fresh world view arrives", () => {
    const client = new FakeWorldClient(view("THINKING", "pending"));
    render(<App client={client} />);
    act(() => client.emitError("世界视图协议不匹配"));

    act(() => client.emitView(view("RUNNING", "pending")));

    expect(document.querySelector(".world-stage")).not.toHaveAttribute("data-stale");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("marks a disconnected view as stale with neutral transport wording", () => {
    const client = new FakeWorldClient(view("THINKING", "pending"));
    render(<App client={client} />);

    act(() => client.emitError("视图连接已断开，正在重连"));

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("世界视图传输异常：视图连接已断开，正在重连");
    expect(alert).not.toHaveTextContent("协议错误");
    expect(document.querySelector(".world-stage")).toHaveAttribute("data-stale", "true");
    expect(screen.getByRole("status")).toHaveTextContent("视图可能已过期");

    act(() => client.emitView(view("RUNNING", "pending")));

    expect(document.querySelector(".world-stage")).not.toHaveAttribute("data-stale");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps both command and transport errors visible in one stack", async () => {
    const client = new FakeWorldClient(view("READY_FOR_RELEASE", "ready"));
    client.failCommands("世界命令提交失败（HTTP 500）");
    render(<App client={client} />);

    await userEvent.click(screen.getByRole("button", { name: "放行世界" }));
    act(() => client.emitError("世界视图协议不匹配"));

    const stack = document.querySelector(".world-stage__errors");
    expect(stack).not.toBeNull();
    const alerts = within(stack as HTMLElement).getAllByRole("alert");
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toHaveTextContent("世界命令提交失败（HTTP 500）");
    expect(alerts[1]).toHaveTextContent("世界视图协议不匹配");
  });

  it("offers an explicit retry command for a recoverable persistence failure", async () => {
    const client = new FakeWorldClient(persistenceFailureView());
    render(<App client={client} />);

    const failure = screen.getByRole("group", { name: "存储错误" });
    expect(within(failure).getByText("disk unavailable")).toBeVisible();
    await userEvent.click(
      within(failure).getByRole("button", { name: "重试存储故障" }),
    );

    expect(client.sentCommands).toContainEqual(
      expect.objectContaining({
        type: "retry_technical_failure",
        failureId: "failure:persistence:1",
      }),
    );
  });
});
