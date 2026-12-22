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

/** 只匹配导出的接口声明，不把 W2-B 的实现方法当成第二份端口契约。 */
export function projectionPortNames(sourceText: string): readonly string[] {
  return [...sourceText.matchAll(/export interface\s+(\w+)\s*\{([^}]*)\}/gu)]
    .filter(([, , body]) => body?.includes("projectNow(agentId"))
    .map(([, name]) => name!);
}

const productionSources = sourceRoots.flatMap((root) => sourceFiles(join(repositoryRoot, root)));

describe("perception projection port ownership", () => {
  it("keeps the projection port declaration solely in the protocol package", () => {
    const declarations = productionSources.flatMap((path) =>
      projectionPortNames(readFileSync(path, "utf8")).map((name) => ({
        path: path.slice(repositoryRoot.length + 1).replaceAll("\\", "/"),
        name,
      })),
    );
    expect(declarations).toEqual([
      {
        path: "packages/protocol/src/perception/perception-contract.ts",
        name: "PerceptionProjectionPort",
      },
    ]);
  });

  it("does not flag a legitimate implementation of the port", () => {
    expect(
      projectionPortNames(`
        export class VisionProjection implements PerceptionProjectionPort {
          projectNow(agentId: AgentId): PerceptionNow { return { visibleEntities: [] }; }
        }
      `),
    ).toEqual([]);
    expect(
      projectionPortNames(
        "export interface PerceptionProjectionPort { projectNow(agentId: AgentId): PerceptionNow; }",
      ),
    ).toEqual(["PerceptionProjectionPort"]);
  });

  it("does not re-export a second perception port from simulation", () => {
    expect(read("packages/simulation/src/index.ts")).not.toContain("l2-perception-contract");
  });
});
