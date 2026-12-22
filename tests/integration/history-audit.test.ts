import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { DomainEventSchema, WorldSnapshotCurrentSchema } from "@god-sim/protocol";
import { createSqliteTimelineStore } from "@god-sim/sqlite-store";

import { testSimulationRulesLock } from "../fixtures/simulation-rules";

const projectRoot = resolve(import.meta.dirname, "../..");
const auditScript = resolve(projectRoot, "scripts", "audit-world-history.mjs");
const temporaryDirectories: string[] = [];
const privateMarker = "PRIVATE_PROMPT_MUST_NOT_BE_PRINTED";

interface RawStatement {
  run(...parameters: readonly unknown[]): unknown;
}

interface RawDatabase {
  prepare(sql: string): RawStatement;
  close(): void;
}

const requireFromSqliteStore = createRequire(
  resolve(projectRoot, "packages", "sqlite-store", "package.json"),
);
const BetterSqlite3 = requireFromSqliteStore("better-sqlite3") as new (
  filename: string,
) => RawDatabase;

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(async (path) => {
      const resolvedPath = resolve(path);
      if (
        dirname(resolvedPath) !== resolve(tmpdir()) ||
        !basename(resolvedPath).startsWith("god-simulation-audit-")
      ) {
        throw new Error(`Refusing to remove unexpected test directory: ${resolvedPath}`);
      }
      await rm(resolvedPath, { recursive: true, force: true });
    }),
  );
});

function runAudit(filename: string) {
  return spawnSync(process.execPath, [auditScript, filename], {
    cwd: projectRoot,
    encoding: "utf8",
  });
}

async function openRawHistory(filename: string): Promise<RawDatabase> {
  const store = await createSqliteTimelineStore({ filename });
  await store.close();
  const raw = new BetterSqlite3(filename);
  raw
    .prepare("INSERT INTO worlds (world_id, created_at) VALUES (?, ?)")
    .run("starter-world", "2026-01-01T00:00:00.000Z");
  return raw;
}

function insertSnapshotRow(
  raw: RawDatabase,
  worldVersion: number,
  checkpointId: string,
  payloadJson: string,
  lastEventSequence: number,
): void {
  raw
    .prepare(
      "INSERT INTO snapshots (world_id, world_version, world_tick, " +
        "last_event_sequence, checkpoint_id, payload_json) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run("starter-world", worldVersion, 1, lastEventSequence, checkpointId, payloadJson);
}

function olderValidSnapshotJson(lastEventSequence: number): string {
  return JSON.stringify(
    WorldSnapshotCurrentSchema.parse({
      schemaVersion: 3,
      worldId: "starter-world",
      worldVersion: 1,
      worldTick: 1,
      lastEventSequence,
      pluginLockHash: "a".repeat(64),
      simulationRulesLock: testSimulationRulesLock,
      history: { mode: "strict", causalFromSequence: 1 },
      causalEventIds: ["event:starter-world:missing"],
      state: { privateMarker },
    }),
  );
}

describe("world history audit", () => {
  it("accepts complete history and reports a missing causal Event without leaking state", async () => {
    const runtimeRoot = await mkdtemp(join(tmpdir(), "god-simulation-audit-"));
    temporaryDirectories.push(runtimeRoot);
    const filename = join(runtimeRoot, "timeline.sqlite");
    const event = DomainEventSchema.parse({
      schemaVersion: 1,
      eventId: "event:starter-world:1",
      worldId: "starter-world",
      worldVersion: 1,
      worldTick: 1,
      sequence: 1,
      parentSequence: null,
      causationId: "cause:audit:1",
      correlationId: "cycle:audit:1",
      type: "decision_requested",
      agentId: "alice",
      requestId: "request:audit:1",
      decisionCycleId: "cycle:audit:1",
      reasonCode: "audit_fixture",
    });
    const snapshot = WorldSnapshotCurrentSchema.parse({
      schemaVersion: 3,
      worldId: "starter-world",
      worldVersion: 1,
      worldTick: 1,
      lastEventSequence: 1,
      pluginLockHash: "a".repeat(64),
      simulationRulesLock: testSimulationRulesLock,
      history: { mode: "strict", causalFromSequence: 1 },
      causalEventIds: [event.eventId],
      state: { privateMarker },
    });
    const store = await createSqliteTimelineStore({ filename });
    try {
      await store.commitCheckpoint({
        checkpointId: "checkpoint:starter-world:1:1" as never,
        events: [event],
        snapshot,
      });
    } finally {
      await store.close();
    }

    const valid = runAudit(filename);
    expect(valid.status).toBe(0);
    expect(valid.stdout).toContain("integrity: ok");
    expect(valid.stdout).toContain("causal snapshots audited: 1");
    expect(valid.stdout).toContain("missing causal events: 0");
    expect(`${valid.stdout}\n${valid.stderr}`).not.toContain(privateMarker);

    const raw = new BetterSqlite3(filename);
    try {
      raw.prepare("DELETE FROM events WHERE event_id = ?").run(event.eventId);
    } finally {
      raw.close();
    }

    const invalid = runAudit(filename);
    expect(invalid.status).not.toBe(0);
    expect(`${invalid.stdout}\n${invalid.stderr}`).toMatch(/missing causal event/i);
    expect(`${invalid.stdout}\n${invalid.stderr}`).toContain(event.eventId);
    expect(`${invalid.stdout}\n${invalid.stderr}`).not.toContain(privateMarker);
  });

  it("reports an unsupported snapshot schema instead of silently skipping the audit", async () => {
    const runtimeRoot = await mkdtemp(join(tmpdir(), "god-simulation-audit-"));
    temporaryDirectories.push(runtimeRoot);
    const filename = join(runtimeRoot, "timeline.sqlite");
    const raw = await openRawHistory(filename);
    const lastEventSequence = 0;
    try {
      insertSnapshotRow(
        raw,
        1,
        "checkpoint:starter-world:1:0",
        olderValidSnapshotJson(lastEventSequence),
        lastEventSequence,
      );
      insertSnapshotRow(
        raw,
        2,
        "checkpoint:starter-world:2:0",
        JSON.stringify({ schemaVersion: 99, privateMarker }),
        lastEventSequence,
      );
    } finally {
      raw.close();
    }

    const result = runAudit(filename);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("causal snapshots audited: 0");
    expect(result.stdout).toContain("unsupported snapshot schemas: 1");
    expect(result.stdout).toMatch(/unsupported snapshot schema:.*schema_version=99/u);
    // 旧版本快照不该被拿来顶替审计：它引用的缺失事件不能出现在输出里。
    expect(result.stdout).not.toContain("missing causal event:");
    expect(`${result.stdout}\n${result.stderr}`).not.toContain(privateMarker);
  });

  it("reports a corrupt latest snapshot without falling back to an older valid snapshot", async () => {
    const runtimeRoot = await mkdtemp(join(tmpdir(), "god-simulation-audit-"));
    temporaryDirectories.push(runtimeRoot);
    const filename = join(runtimeRoot, "timeline.sqlite");
    const raw = await openRawHistory(filename);
    const lastEventSequence = 0;
    try {
      insertSnapshotRow(
        raw,
        1,
        "checkpoint:starter-world:1:0",
        olderValidSnapshotJson(lastEventSequence),
        lastEventSequence,
      );
      insertSnapshotRow(
        raw,
        2,
        "checkpoint:starter-world:2:0",
        "{not-json",
        lastEventSequence,
      );
    } finally {
      raw.close();
    }

    const result = runAudit(filename);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("causal snapshots audited: 0");
    expect(result.stdout).toContain("invalid snapshots: 1");
    expect(result.stdout).toMatch(/invalid snapshot: world=starter-world/u);
    expect(result.stdout).not.toContain("missing causal event:");
    expect(`${result.stdout}\n${result.stderr}`).not.toContain(privateMarker);
  });
});
