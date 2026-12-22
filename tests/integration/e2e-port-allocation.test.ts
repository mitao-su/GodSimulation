import { createServer } from "node:net";

import { describe, expect, it } from "vitest";

import { allocateFreePort } from "../e2e/test-app";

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
