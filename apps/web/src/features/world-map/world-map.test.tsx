// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WorldViewSchema, type WorldView } from "@god-sim/protocol";

import { WorldMap } from "./world-map";

const initialize = vi.fn();
const renderFrame = vi.fn();
const setZoom = vi.fn();
const destroy = vi.fn();

vi.mock("./pixi-world-renderer", () => ({
  PixiWorldRenderer: class {
    initialize = initialize;
    render = renderFrame;
    setZoom = setZoom;
    destroy = destroy;
  },
}));

function view(): WorldView {
  return WorldViewSchema.parse({
    schemaVersion: 1,
    revision: 1,
    worldId: "starter-world",
    worldName: "Starter Home",
    worldVersion: 3,
    worldTick: 12,
    gameTime: { day: 1, hour: 8, minute: 1 },
    mode: "RUNNING",
    reviewRequired: true,
    pauseReason: null,
    map: { width: 18, height: 12, tileSize: 16, zones: [], tiles: [] },
    entities: [],
    agents: [],
    pendingDecisions: [],
    recentEvents: [],
    technicalFailure: null,
  });
}

describe("地图缩放控件", () => {
  beforeEach(() => {
    initialize.mockResolvedValue(undefined);
    renderFrame.mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("渲染器正常时显示缩放控件", async () => {
    render(<WorldMap view={view()} onSelect={() => undefined} />);

    expect(await screen.findByRole("group", { name: "地图缩放" })).toBeVisible();
  });

  it("地图渲染失败时隐藏缩放控件并暴露错误", async () => {
    initialize.mockRejectedValue(new Error("WebGL 不可用"));
    render(<WorldMap view={view()} onSelect={() => undefined} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("地图渲染失败：WebGL 不可用");
    expect(screen.queryByRole("group", { name: "地图缩放" })).not.toBeInTheDocument();
  });
});
