import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  BOARD_FILENAME,
  BOARD_HEADER,
  appendMessage,
  ensureBoard,
  formatEntry,
  parseEntry,
} from "./board.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const boardScript = resolve(repositoryRoot, "scripts", "board.mjs");
const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "god-sim-board-"));
  temporaryDirectories.push(directory);
  return directory;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function directAppend(boardPath: string): void {
  writeFileSync(boardPath, "direct write\n", { flag: "a" });
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("board entry format", () => {
  it("parses name：content and canonicalizes the separator", () => {
    expect(parseEntry("alice：你好：世界")).toEqual({ name: "alice", content: "你好：世界" });
    expect(parseEntry(" alice :  hello world ")).toEqual({
      name: "alice",
      content: "hello world",
    });
    expect(formatEntry(parseEntry("alice:hello"))).toBe("alice：hello\n");
  });

  it.each([
    ["", /不能为空/],
    ["alice only", /name：content/],
    ["：content", /name 不合法/],
    ["al ice：content", /name 不合法/],
    ["../alice：content", /name 不合法/],
    ["alice：   ", /content 不能为空/],
    ["alice：line1\nline2", /单行/],
  ])("rejects malformed entry %j", (input, pattern) => {
    expect(() => parseEntry(input)).toThrow(pattern);
  });
});

describe("board tool add", () => {
  it("creates BOARD.md with header, appends a line, and keeps it read-only", async () => {
    const directory = makeTemporaryDirectory();
    const boardPath = join(directory, BOARD_FILENAME);

    const result = await appendMessage("alice：第一条", { boardPath, cwd: directory });

    expect(result).toMatchObject({ name: "alice", content: "第一条" });
    expect(readFileSync(boardPath, "utf8")).toBe(`${BOARD_HEADER}alice：第一条\n`);
    expect(statSync(boardPath).mode & 0o222).toBe(0);
    expect(() => directAppend(boardPath)).toThrow();
  });

  it("appends lines without rewriting existing content", async () => {
    const directory = makeTemporaryDirectory();
    const boardPath = join(directory, BOARD_FILENAME);

    await appendMessage("alice：第一条", { boardPath, cwd: directory });
    await appendMessage("bob: 第二条", { boardPath, cwd: directory });

    expect(readFileSync(boardPath, "utf8")).toBe(
      `${BOARD_HEADER}alice：第一条\nbob：第二条\n`,
    );
    expect(statSync(boardPath).mode & 0o222).toBe(0);
  });

  it("keeps existing lines and inserts a missing newline before appending", async () => {
    const directory = makeTemporaryDirectory();
    const boardPath = join(directory, BOARD_FILENAME);
    writeFileSync(boardPath, "legacy：existing line");

    await appendMessage("alice：new", { boardPath, cwd: directory });

    expect(readFileSync(boardPath, "utf8")).toBe("legacy：existing line\nalice：new\n");
    expect(statSync(boardPath).mode & 0o222).toBe(0);
  });

  it("ensureBoard creates an empty read-only board with the header", () => {
    const directory = makeTemporaryDirectory();
    const boardPath = join(directory, "nested", BOARD_FILENAME);

    ensureBoard(boardPath);

    expect(readFileSync(boardPath, "utf8")).toBe(BOARD_HEADER);
    expect(statSync(boardPath).mode & 0o222).toBe(0);
  });
});

describe("board tool in agent worktrees", () => {
  it("writes to the main worktree board from .worktree/<name> and enforces the signature", () => {
    const directory = makeTemporaryDirectory();
    const mainCheckout = join(directory, "repo");
    mkdirSync(join(mainCheckout, "scripts"), { recursive: true });
    copyFileSync(boardScript, join(mainCheckout, "scripts", "board.mjs"));
    writeFileSync(join(mainCheckout, ".gitignore"), ".worktree/\nBOARD.md\n");
    runGit(mainCheckout, ["init", "-q"]);
    runGit(mainCheckout, ["add", "."]);
    runGit(mainCheckout, [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=test",
      "commit",
      "-qm",
      "init",
    ]);
    const worktree = join(mainCheckout, ".worktree", "alice");
    runGit(mainCheckout, ["worktree", "add", worktree, "-b", "alice-work", "HEAD"]);

    const env = { ...process.env };
    delete env.GOD_SIM_BOARD_FILE;
    const worktreeScript = join(worktree, "scripts", "board.mjs");

    const accepted = spawnSync(
      process.execPath,
      [worktreeScript, "add", "alice：来自 worktree"],
      { cwd: worktree, encoding: "utf8", env },
    );

    expect(accepted.status).toBe(0);
    expect(readFileSync(join(mainCheckout, BOARD_FILENAME), "utf8")).toBe(
      `${BOARD_HEADER}alice：来自 worktree\n`,
    );
    expect(existsSync(join(worktree, BOARD_FILENAME))).toBe(false);

    const rejected = spawnSync(process.execPath, [worktreeScript, "add", "bob：冒名"], {
      cwd: worktree,
      encoding: "utf8",
      env,
    });

    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain('留言署名必须为 "alice"');
    expect(readFileSync(join(mainCheckout, BOARD_FILENAME), "utf8")).toBe(
      `${BOARD_HEADER}alice：来自 worktree\n`,
    );
  });

  it("rejects malformed CLI input with a non-zero exit code", () => {
    const directory = makeTemporaryDirectory();
    const boardPath = join(directory, BOARD_FILENAME);

    const result = spawnSync(process.execPath, [boardScript, "add", "missing separator"], {
      encoding: "utf8",
      env: { ...process.env, GOD_SIM_BOARD_FILE: boardPath },
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("name：content");
    expect(existsSync(boardPath)).toBe(false);
  });
});
