import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { loadLocalConfig } from "./local-config";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function projectDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "god-sim-config-"));
  temporaryDirectories.push(path);
  return path;
}

describe("local configuration", () => {
  it("loads the local model file without placing its secret in diagnostics", async () => {
    const projectRoot = await projectDirectory();
    await writeFile(
      join(projectRoot, "free_model.local"),
      [
        "BASE_URL=https://models.example/v1",
        "API_KEY=test-secret-value",
        "MODEL=free/example",
      ].join("\n"),
      "utf8",
    );

    const config = await loadLocalConfig({ projectRoot, environment: {} });

    expect(config.decisionProvider).toEqual({
      kind: "openrouter",
      model: {
        endpoint: "https://models.example/v1/chat/completions",
        apiKey: "test-secret-value",
        model: "free/example",
        timeoutMs: 120_000,
        appTitle: "God Simulation",
      },
    });
    expect(JSON.stringify(config.diagnostics)).not.toContain("test-secret-value");
  });

  it("normalizes the OpenRouter API root to its versioned completion endpoint", async () => {
    const projectRoot = await projectDirectory();
    await writeFile(
      join(projectRoot, "free_model.local"),
      [
        "BASE_URL=https://openrouter.ai/api",
        "API_KEY=test-secret-value",
        "MODEL=minimax/minimax-m3:free",
      ].join("\n"),
      "utf8",
    );

    const config = await loadLocalConfig({ projectRoot, environment: {} });

    expect(config.decisionProvider).toMatchObject({
      kind: "openrouter",
      model: {
        endpoint: "https://openrouter.ai/api/v1/chat/completions",
      },
    });
  });

  it("reports the config file and key when BASE_URL is not a valid URL", async () => {
    const projectRoot = await projectDirectory();
    await writeFile(
      join(projectRoot, "free_model.local"),
      [
        "BASE_URL=not-a-url",
        "API_KEY=test-secret-value",
        "MODEL=free/example",
      ].join("\n"),
      "utf8",
    );

    const failure = await loadLocalConfig({ projectRoot, environment: {} }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(Error);
    if (!(failure instanceof Error)) throw new Error("Expected config load to fail");
    expect(failure.message).toBe(`Invalid BASE_URL in ${join(projectRoot, "free_model.local")}`);
    expect(failure.message).not.toContain("test-secret-value");
    expect(failure.cause).toBeInstanceOf(TypeError);
  });

  it("rejects a non-http(s) BASE_URL at the config boundary", async () => {
    const projectRoot = await projectDirectory();
    await writeFile(
      join(projectRoot, "free_model.local"),
      [
        "BASE_URL=file:///tmp/models",
        "API_KEY=test-secret-value",
        "MODEL=free/example",
      ].join("\n"),
      "utf8",
    );

    const failure = await loadLocalConfig({ projectRoot, environment: {} }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(Error);
    if (!(failure instanceof Error)) throw new Error("Expected config load to fail");
    expect(failure.message).toContain(`Invalid BASE_URL in ${join(projectRoot, "free_model.local")}`);
    expect(failure.message).toContain("unsupported protocol");
  });

  it("supports deterministic fixed mode without a model key file", async () => {
    const projectRoot = await projectDirectory();
    const config = await loadLocalConfig({
      projectRoot,
      environment: { GOD_SIM_DECISION_PROVIDER: "fixed" },
    });

    expect(config.decisionProvider).toEqual({ kind: "fixed" });
    expect(config.rulesDirectory).toBe(join(projectRoot, "content", "rules"));
  });

  it("loads the bundled entry declared by each runtime plugin", async () => {
    const projectRoot = await projectDirectory();
    const config = await loadLocalConfig({
      projectRoot,
      environment: { GOD_SIM_DECISION_PROVIDER: "fixed" },
    });

    expect(config.pluginDescriptors.map((descriptor) => descriptor.entryPath)).toEqual([
      join(projectRoot, "plugins", "spatial-objects", "dist", "index.js"),
      join(projectRoot, "plugins", "home-objects", "dist", "index.js"),
      join(projectRoot, "plugins", "starter-agents", "dist", "index.js"),
    ]);
  });

  it("finds the workspace root when launched from the local-server package", async () => {
    const projectRoot = await projectDirectory();
    const workingDirectory = join(projectRoot, "apps", "local-server");
    await mkdir(workingDirectory, { recursive: true });
    await writeFile(join(projectRoot, "pnpm-workspace.yaml"), "packages: []\n", "utf8");

    const config = await loadLocalConfig({
      workingDirectory,
      environment: { GOD_SIM_DECISION_PROVIDER: "fixed" },
    });

    expect(config.projectRoot).toBe(projectRoot);
  });
});
