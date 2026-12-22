import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const repositoryRoot = join(import.meta.dirname, "..", "..");
const sourceRoots = ["apps", "packages", "plugins"];
const portNames = ["PerceptionProjectionPort", "SoundPropagationPort"] as const;
const barrels = [
  "packages/protocol/src/index.ts",
  "packages/simulation/src/index.ts",
] as const;

interface ExportedDeclaration {
  readonly name: string;
  readonly owner: string;
  readonly path: string;
}

function sourceFiles(directory: string): readonly string[] {
  const collected: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) {
      if (["dist", "dist-types", "node_modules"].includes(entry)) continue;
      collected.push(...sourceFiles(path));
    } else if (/\.tsx?$/u.test(entry) && !/\.(?:test|spec)\./u.test(entry)) {
      collected.push(path);
    }
  }
  return collected;
}

function relativePath(path: string): string {
  return path.slice(repositoryRoot.length + 1).replaceAll("\\", "/");
}

function ownerOf(path: string): string {
  const parts = path.split("/");
  return `${parts[0]}/${parts[1]}`;
}

function parse(path: string, text: string): ts.SourceFile {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

/** 只收集带 export 修饰符的声明节点，不扫源码文本、不把方法体或字符串当声明。 */
function exportedDeclarationsIn(path: string, text: string): readonly ExportedDeclaration[] {
  const source = parse(path, text);
  const owner = ownerOf(path);
  const found: ExportedDeclaration[] = [];
  for (const statement of source.statements) {
    if (!ts.canHaveModifiers(statement)) continue;
    const modifiers = ts.getModifiers(statement);
    if (!modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
      continue;
    }
    if (
      ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isEnumDeclaration(statement) ||
      ts.isFunctionDeclaration(statement)
    ) {
      if (statement.name) found.push({ name: statement.name.text, owner, path });
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) {
          found.push({ name: declaration.name.text, owner, path });
        }
      }
    }
  }
  return found;
}

/** 包根若直接具名再导出端口名，唯一性断言就漏了一条入口。 */
function namedBarrelExports(path: string): readonly string[] {
  const source = parse(path, readFileSync(join(repositoryRoot, path), "utf8"));
  return source.statements
    .filter(ts.isExportDeclaration)
    .flatMap((statement) =>
      statement.exportClause && ts.isNamedExports(statement.exportClause)
        ? statement.exportClause.elements.map((element) => element.name.text)
        : [],
    );
}

const declarations = sourceRoots
  .flatMap((root) => sourceFiles(join(repositoryRoot, root)))
  .flatMap((path) =>
    exportedDeclarationsIn(relativePath(path), readFileSync(path, "utf8")),
  );

describe("exported declaration ownership", () => {
  it("keeps each perception and sound port as a single declared export in protocol", () => {
    for (const name of portNames) {
      expect(
        declarations.filter((declaration) => declaration.name === name).map(
          (declaration) => declaration.owner,
        ),
        name,
      ).toEqual(["packages/protocol"]);
    }
  });

  it("does not confuse a legal implementation method with an exported declaration", () => {
    const implementation = `export class Projection {
  projectNow(agentId: string): string {
    return agentId;
  }
}
`;
    expect(
      exportedDeclarationsIn(
        "packages/simulation/src/perception/example.ts",
        implementation,
      ).map((declaration) => declaration.name),
    ).toEqual(["Projection"]);
  });

  it("keeps package barrels from directly re-exporting a port name", () => {
    for (const barrel of barrels) {
      expect(
        namedBarrelExports(barrel).filter((name) =>
          portNames.some((port) => port === name),
        ),
        barrel,
      ).toEqual([]);
    }
  });
});
