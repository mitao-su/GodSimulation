import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type TestScenario =
  | "basic-loop"
  | "bladder-toilet"
  | "review-mode"
  | "technical-retry";

export interface RunningTestApp {
  readonly url: string;
  stop(): Promise<void>;
}

const projectRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));

/** 多 worktree 并行跑 e2e 时不能用固定端口，由操作系统分配当前空闲端口。 */
export async function allocateFreePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.unref();
    probe.once("error", rejectPort);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : undefined;
      probe.close((error) => {
        if (error) rejectPort(error);
        else if (port === undefined) rejectPort(new Error("Unable to allocate a free port"));
        else resolvePort(port);
      });
    });
  });
}

export function isPortCollision(error: unknown): boolean {
  return error instanceof Error && error.message.includes("EADDRINUSE");
}

/** 分配端口到子进程 bind 之间有 TOCTOU 窗口，被别的 e2e 抢占时只重试一次。 */
export async function retryOnPortCollision<T>(
  attempt: (port: number) => Promise<T>,
  allocate: () => Promise<number> = allocateFreePort,
): Promise<T> {
  for (let retries = 0; ; retries += 1) {
    const port = await allocate();
    try {
      return await attempt(port);
    } catch (error) {
      if (retries === 0 && isPortCollision(error)) continue;
      throw error;
    }
  }
}

/** 追加时立即捕获 ready 行，避免日志把只保留 8k 的输出缓冲区截断后丢掉就绪证据。 */
export function createOutputTrace(): {
  append(chunk: string): void;
  read(): string;
  readyUrl(): string | null;
} {
  let output = "";
  let ready: string | null = null;
  return {
    append(chunk: string): void {
      output = `${output}${chunk}`;
      ready ??= readReadyUrl(output);
      output = output.slice(-8_000);
    },
    read: () => output,
    readyUrl: () => ready,
  };
}

function outputTail(child: ChildProcessWithoutNullStreams): {
  readOutput(): string;
  readReadyUrl(): string | null;
} {
  const trace = createOutputTrace();
  const append = (chunk: Buffer): void => trace.append(chunk.toString("utf8"));
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  return { readOutput: trace.read, readReadyUrl: trace.readyUrl };
}

/** 子进程自己打印的 status:ready 行；只认这份证据，避免连到抢占同一端口的其他 e2e 服务。 */
export function readReadyUrl(output: string): string | null {
  for (const line of output.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const value: unknown = JSON.parse(trimmed);
      if (
        typeof value === "object" &&
        value !== null &&
        "status" in value &&
        value.status === "ready" &&
        "url" in value &&
        typeof value.url === "string"
      ) {
        return value.url;
      }
    } catch {
      // 普通日志行不是 JSON。
    }
  }
  return null;
}

async function waitForReady(
  child: ChildProcessWithoutNullStreams,
  url: string,
  readOutput: () => string,
  readReadyUrl: () => string | null,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Test app exited with code ${child.exitCode}:\n${readOutput()}`);
    }
    const readyUrl = readReadyUrl();
    if (readyUrl !== null) {
      if (readyUrl !== url) {
        throw new Error(`Test app reported ${readyUrl} but ${url} was expected:\n${readOutput()}`);
      }
      try {
        const response = await fetch(`${url}/api/health`);
        if (response.ok) return;
      } catch {
        // The local listener is still starting.
      }
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }
  throw new Error(`Timed out waiting for ${url}:\n${readOutput()}`);
}

async function waitForExit(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolveExit) => {
    const timeout = setTimeout(() => {
      child.kill();
      resolveExit();
    }, 5_000);
    child.once("exit", () => {
      clearTimeout(timeout);
      resolveExit();
    });
  });
}

export async function launchTestApp(scenario: TestScenario): Promise<RunningTestApp> {
  return retryOnPortCollision(async (port) => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "scripts/start-test-app.mjs",
        "--scenario",
        scenario,
        "--port",
        String(port),
      ],
      {
        cwd: projectRoot,
        env: { ...process.env, GOD_SIM_DECISION_PROVIDER: "fixed" },
        stdio: "pipe",
        windowsHide: true,
      },
    );
    const { readOutput, readReadyUrl } = outputTail(child);
    const url = `http://127.0.0.1:${port}`;
    try {
      await waitForReady(child, url, readOutput, readReadyUrl);
    } catch (error) {
      child.kill();
      await waitForExit(child);
      throw error;
    }
    let stopped = false;
    return {
      url,
      async stop(): Promise<void> {
        if (stopped) return;
        stopped = true;
        child.stdin.end("shutdown\n");
        await waitForExit(child);
        if (child.exitCode !== 0 && child.exitCode !== null) {
          throw new Error(`Test app stopped with code ${child.exitCode}:\n${readOutput()}`);
        }
      },
    };
  });
}
