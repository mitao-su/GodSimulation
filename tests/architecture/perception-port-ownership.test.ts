import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const repositoryRoot = join(import.meta.dirname, "..", "..");
const sourceRoots = ["apps", "packages", "plugins"];

function sourceFiles(directory: string): readonly string[] {
  const collected: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) {
      if (["dist", "dist-types", "node_modules"].includes(entry)) continue;
      collected.push(...sourceFiles(path));
    } else if (/\.(?:ts|tsx|mjs|js)$/u.test(entry) && !/\.(?:test|spec)\./u.test(entry)) {
      collected.push(path);
    }
  }
  return collected;
}

function read(relativePath: string): string {
  return readFileSync(join(repositoryRoot, relativePath), "utf8");
}

const productionSources = sourceRoots.flatMap((root) => sourceFiles(join(repositoryRoot, root)));

describe("perception projection port ownership", () => {
  it("keeps the projection port solely in the protocol package", () => {
    const declarations = productionSources.filter((path) =>
      readFileSync(path, "utf8").includes("projectNow(agentId"),
    );
    expect(declarations.map((path) => path.slice(repositoryRoot.length + 1).replaceAll("\\", "/"))).toEqual(
      ["packages/protocol/src/perception/perception-contract.ts"],
    );
    expect(read("packages/protocol/src/perception/perception-contract.ts")).toContain(
      "export interface PerceptionProjectionPort",
    );
  });

  it("does not re-export a second perception port from simulation", () => {
    expect(read("packages/simulation/src/index.ts")).not.toContain("l2-perception-contract");
  });
});
