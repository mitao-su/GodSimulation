import { EventEmitter } from "node:events";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { testSimulationRulesLock } from "../testing/simulation-rules-test-fixture";

const fork = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", () => ({ fork }));

import { ProcessWorkerSupervisor } from "./worker-supervisor";

class FakeChild extends EventEmitter {
  connected = true;
  killCount = 0;
  shutdownError: Error | null = null;
  readonly sentTypes: string[] = [];

  send(message: { readonly type: string }, callback: (error: Error | null) => void): void {
    this.sentTypes.push(message.type);
    if (message.type === "initialize") {
      this.emit("message", { type: "worker_ready", protocolVersion: 1 });
    }
    queueMicrotask(() => {
      if (message.type === "shutdown" && this.shutdownError) {
        callback(this.shutdownError);
        return;
      }
      callback(null);
      if (message.type === "shutdown") {
        this.connected = false;
        this.emit("exit", 0, null);
      }
    });
  }

  kill(): boolean {
    this.killCount += 1;
    this.connected = false;
    queueMicrotask(() => this.emit("exit", 0, null));
    return true;
  }
}

async function startSupervisor(child: FakeChild): Promise<ProcessWorkerSupervisor> {
  fork.mockReturnValue(child);
  const worker = new ProcessWorkerSupervisor({
    entryPath: "worker.js",
    pluginDescriptors: [],
    cwd: ".",
  });
  await worker.start({
    type: "initialize",
    protocolVersion: 1,
    worldDefinition: {},
    pluginLock: {
      hash: "a".repeat(64),
      entries: [
        {
          pluginId: "fixture",
          version: "1.0.0",
          stateVersion: 1,
          buildHash: "a".repeat(64),
        },
      ],
    },
    simulationRulesLock: testSimulationRulesLock,
    reviewRequired: true,
    deterministicSeed: 1,
  });
  return worker;
}

beforeEach(() => {
  fork.mockReset();
});

describe("process worker supervisor shutdown", () => {
  it("kills and awaits the worker when the shutdown message cannot be sent", async () => {
    const child = new FakeChild();
    const worker = await startSupervisor(child);
    child.shutdownError = new Error("shutdown IPC failed");

    await expect(worker.stop()).rejects.toThrow("shutdown IPC failed");
    expect(child.killCount).toBe(1);
    expect(child.connected).toBe(false);
    // 清理完成后再次 stop 应立即返回，不会遗留待回收的子进程。
    await expect(worker.stop()).resolves.toBeUndefined();
  });

  it("sends shutdown and awaits a normal exit", async () => {
    const child = new FakeChild();
    const worker = await startSupervisor(child);

    await worker.stop();

    expect(child.sentTypes).toEqual(["initialize", "shutdown"]);
    expect(child.killCount).toBe(0);
  });
});
