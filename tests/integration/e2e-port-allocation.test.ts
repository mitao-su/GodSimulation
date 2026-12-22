import { readFile } from "node:fs/promises";
import { createServer } from "node:net";

import { describe, expect, it } from "vitest";

import {
  allocateFreePort,
  createOutputTrace,
  readReadyUrl,
  retryOnPortCollision,
} from "../e2e/test-app";

async function occupy(port: number): Promise<() => Promise<void>> {
  const server = createServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, "127.0.0.1", () => resolveListen());
  });
  return () =>
    new Promise<void>((resolveClose, rejectClose) => {
      server.close((error) => (error ? rejectClose(error) : resolveClose()));
    });
}

describe("e2e test app port allocation", () => {
  it("returns a port that the test app can actually bind", async () => {
    const port = await allocateFreePort();
    expect(Number.isInteger(port)).toBe(true);
    expect(port).toBeGreaterThan(0);
    const release = await occupy(port);
    await release();
  });

  it("never hands out a port already used by another parallel e2e run", async () => {
    const occupied = await allocateFreePort();
    const releaseOccupied = await occupy(occupied);
    const releases: Array<() => Promise<void>> = [];
    try {
      for (let index = 0; index < 3; index += 1) {
        const port = await allocateFreePort();
        expect(port).not.toBe(occupied);
        releases.push(await occupy(port));
      }
    } finally {
      for (const release of releases) await release();
      await releaseOccupied();
    }
  });
});

describe("e2e port collision retry", () => {
  it("retries once with a fresh port when the child loses the bind race", async () => {
    const ports = [5_001, 5_002];
    const usedPorts: number[] = [];
    const result = await retryOnPortCollision(
      async (port) => {
        usedPorts.push(port);
        if (usedPorts.length === 1) throw new Error("listen EADDRINUSE: address already in use");
        return `http://127.0.0.1:${port}`;
      },
      async () => ports.shift() ?? 0,
    );

    expect(usedPorts).toEqual([5_001, 5_002]);
    expect(result).toBe("http://127.0.0.1:5002");
  });

  it("does not retry unrelated startup failures", async () => {
    let attempts = 0;
    await expect(
      retryOnPortCollision(
        async () => {
          attempts += 1;
          throw new Error("Unsupported test scenario");
        },
        async () => 5_003,
      ),
    ).rejects.toThrow(/Unsupported test scenario/);
    expect(attempts).toBe(1);
  });

  it("surfaces the error when the retry also hits a port collision", async () => {
    let attempts = 0;
    await expect(
      retryOnPortCollision(
        async () => {
          attempts += 1;
          throw new Error("listen EADDRINUSE: address already in use");
        },
        async () => 5_004 + attempts,
      ),
    ).rejects.toThrow(/EADDRINUSE/);
    expect(attempts).toBe(2);
  });

  it("keeps the production startup path on the same retry wrapper", async () => {
    const source = await readFile(
      new URL("../e2e/production-startup.spec.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain("retryOnPortCollision(");
    expect(source).not.toContain("allocateFreePort(");
  });
});

describe("e2e test app readiness evidence", () => {
  it("only accepts the child's own status:ready line", () => {
    const ready = '{"status":"ready","scenario":"basic-loop","url":"http://127.0.0.1:4411"}';
    expect(readReadyUrl(["server starting", ready, ""].join("\n"))).toBe(
      "http://127.0.0.1:4411",
    );
    expect(readReadyUrl("server starting\n")).toBeNull();
    expect(readReadyUrl('{"status":"starting","url":"http://127.0.0.1:4411"}')).toBeNull();
    expect(readReadyUrl('{"status":"ready"}')).toBeNull();
    expect(readReadyUrl("not json {\n")).toBeNull();
  });

  it("requires waitForReady to consume the ready-line evidence", async () => {
    const source = await readFile(new URL("../e2e/test-app.ts", import.meta.url), "utf8");
    expect(source).toContain("const readyUrl = readReadyUrl();");
    expect(source).toContain("if (readyUrl !== url)");
  });

  it("keeps the ready evidence when later output truncates the buffer", () => {
    const trace = createOutputTrace();
    trace.append(`${"x".repeat(9_000)}\n`);
    trace.append(
      '{"status":"ready","scenario":"basic-loop","url":"http://127.0.0.1:4411"}\n',
    );
    trace.append("y".repeat(9_000));

    expect(trace.readyUrl()).toBe("http://127.0.0.1:4411");
    expect(trace.read()).not.toContain('"status":"ready"');
  });
});
