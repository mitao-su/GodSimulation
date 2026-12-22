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
  BOARD_ARCHIVE_FILENAME,
  BOARD_FILENAME,
  BOARD_HEADER,
  BOARD_MAX_ENTRIES,
  BOARD_SUMMARY_START,
  appendMessage,
  compactBoard,
  ensureBoard,
  exportBoardOverflow,
  formatEntry,
  getBoardArchiveStats,
  getBoardStats,
  parseBoardContent,
  parseEntry,
  renderBoardContent,
  searchBoardArchive,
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
    expect(parseEntry(" 管理员 : 你好 ")).toEqual({ name: "管理员", content: "你好" });
    expect(parseEntry("café_2：hi")).toEqual({ name: "café_2", content: "hi" });
    expect(parseEntry("１号：hi")).toEqual({ name: "１号", content: "hi" });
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
    ["🚀：hi", /name 不合法/],
    ["-alice：content", /name 不合法/],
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

  it("drops the oldest entries like a queue once above the cap, keeping the summary and read-only mode", async () => {
    const directory = makeTemporaryDirectory();
    const boardPath = join(directory, BOARD_FILENAME);
    for (const message of ["alice：msg-1", "alice：msg-2", "alice：msg-3"]) {
      await appendMessage(message, { boardPath, cwd: directory, maxEntries: 3 });
    }

    const fourth = await appendMessage("alice：msg-4", { boardPath, cwd: directory, maxEntries: 3 });
    expect(fourth.dropped).toBe(1);
    expect(parseBoardContent(readFileSync(boardPath, "utf8")).entries).toEqual([
      "alice：msg-2",
      "alice：msg-3",
      "alice：msg-4",
    ]);

    await compactBoard({ boardPath, keep: 2, expectedTotal: 3, summary: "旧摘要" });
    await appendMessage("alice：msg-5", { boardPath, cwd: directory, maxEntries: 3 });
    const sixth = await appendMessage("alice：msg-6", { boardPath, cwd: directory, maxEntries: 3 });
    expect(sixth.dropped).toBe(1);
    expect(parseBoardContent(readFileSync(boardPath, "utf8"))).toEqual({
      summary: "旧摘要",
      entries: ["alice：msg-4", "alice：msg-5", "alice：msg-6"],
    });
    expect(statSync(boardPath).mode & 0o222).toBe(0);
    expect(() => directAppend(boardPath)).toThrow();

    const archivePath = join(directory, "data", BOARD_ARCHIVE_FILENAME);
    expect(await getBoardArchiveStats({ boardPath })).toMatchObject({ total: 2, path: archivePath });
    expect(statSync(archivePath).mode & 0o222).toBe(0);
    expect(await searchBoardArchive("msg-1", { boardPath })).toMatchObject({
      query: "msg-1",
      total: 1,
      matches: [{ entry: "alice：msg-1", reason: "add-cap" }],
    });
    expect(await searchBoardArchive("msg-3", { boardPath })).toMatchObject({
      total: 1,
      matches: [{ entry: "alice：msg-3", reason: "add-cap" }],
    });
    expect((await searchBoardArchive("msg-2", { boardPath })).total).toBe(0);
    expect((await searchBoardArchive("alice msg-1", { boardPath })).total).toBe(1);
    expect((await searchBoardArchive("msg-1", { boardPath, limit: 1 })).matches).toHaveLength(1);
  });

  it("aborts the append without dropping entries when the archive database cannot be written", async () => {
    const directory = makeTemporaryDirectory();
    const boardPath = join(directory, BOARD_FILENAME);
    for (const message of ["alice：msg-1", "alice：msg-2", "alice：msg-3"]) {
      await appendMessage(message, { boardPath, cwd: directory, maxEntries: 3 });
    }
    const blockedArchive = join(directory, "blocked-archive.sqlite");
    writeFileSync(blockedArchive, "not a sqlite database", "utf8");
    const before = readFileSync(boardPath, "utf8");

    await expect(
      appendMessage("alice：msg-4", {
        boardPath,
        cwd: directory,
        maxEntries: 3,
        archivePath: blockedArchive,
      }),
    ).rejects.toThrow();
    expect(readFileSync(boardPath, "utf8")).toBe(before);
    expect(statSync(boardPath).mode & 0o222).toBe(0);
  });

  it("keeps at most BOARD_MAX_ENTRIES entries by default when appending", async () => {
    const directory = makeTemporaryDirectory();
    const boardPath = join(directory, BOARD_FILENAME);
    const entries = Array.from(
      { length: BOARD_MAX_ENTRIES },
      (_, index) => `alice：msg-${index + 1}`,
    );
    writeFileSync(boardPath, renderBoardContent({ summary: null, entries }), "utf8");

    const result = await appendMessage("bob：newest", { boardPath, cwd: directory });

    expect(result.dropped).toBe(1);
    const parsed = parseBoardContent(readFileSync(boardPath, "utf8"));
    expect(parsed.entries).toHaveLength(BOARD_MAX_ENTRIES);
    expect(parsed.entries[0]).toBe("alice：msg-2");
    expect(parsed.entries.at(-1)).toBe("bob：newest");
    expect(statSync(boardPath).mode & 0o222).toBe(0);
    expect((await searchBoardArchive("msg-1", { boardPath })).matches[0]?.entry).toBe(
      "alice：msg-1",
    );
  });

  it("escapes LIKE wildcards and validates archive search boundaries", async () => {
    const directory = makeTemporaryDirectory();
    const boardPath = join(directory, BOARD_FILENAME);
    // maxEntries: 1 让前三条进入归档，最后一条留在队列里；归档中含一条不含下划线的留言。
    for (const message of [
      "alice：100%_done\\path",
      "alice：100X_done",
      "alice：plain entry",
      "alice：final entry",
    ]) {
      await appendMessage(message, { boardPath, cwd: directory, maxEntries: 1 });
    }

    expect(await searchBoardArchive("%", { boardPath })).toMatchObject({
      total: 1,
      matches: [{ entry: "alice：100%_done\\path", reason: "add-cap" }],
    });
    expect((await searchBoardArchive("plain", { boardPath })).total).toBe(1);
    expect((await searchBoardArchive("_", { boardPath })).total).toBe(2);
    expect((await searchBoardArchive("\\", { boardPath })).total).toBe(1);
    expect((await searchBoardArchive("100%_done", { boardPath })).total).toBe(1);
    expect((await searchBoardArchive("100% _done", { boardPath })).total).toBe(1);
    await expect(searchBoardArchive("", { boardPath })).rejects.toThrow(/需要关键词/);
    await expect(searchBoardArchive("x", { boardPath, limit: 0 })).rejects.toThrow(/正整数/);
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
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, GOD_SIM_BOARD_FILE: boardPath },
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("name：content");
    expect(existsSync(boardPath)).toBe(false);
  });
});

describe("board tool maintenance", () => {
  it("compacts older messages into a summary, keeps the latest N, and stays read-only", async () => {
    const directory = makeTemporaryDirectory();
    const boardPath = join(directory, BOARD_FILENAME);
    for (let index = 1; index <= 7; index += 1) {
      await appendMessage(`alice：msg-${index}`, { boardPath, cwd: directory });
    }

    expect(getBoardStats({ boardPath, limit: 5 })).toMatchObject({
      total: 7,
      limit: 5,
      overflow: 2,
    });

    const overflowPath = join(directory, "overflow.txt");
    const exported = await exportBoardOverflow({ boardPath, keep: 5, out: overflowPath });
    expect(exported).toMatchObject({ total: 7, overflow: 2 });
    const overflowText = readFileSync(overflowPath, "utf8");
    expect(overflowText).toContain("alice：msg-1\nalice：msg-2");
    expect(overflowText).not.toContain("msg-3");

    const result = await compactBoard({
      boardPath,
      keep: 5,
      expectedTotal: 7,
      summary: "前两条留言摘要",
    });
    expect(result).toMatchObject({ compacted: true, total: 7, kept: 5, dropped: 2 });

    const content = readFileSync(boardPath, "utf8");
    expect(content).toContain(BOARD_SUMMARY_START);
    expect(content).toContain("前两条留言摘要");
    expect(parseBoardContent(content)).toEqual({
      summary: "前两条留言摘要",
      entries: [
        "alice：msg-3",
        "alice：msg-4",
        "alice：msg-5",
        "alice：msg-6",
        "alice：msg-7",
      ],
    });
    expect(statSync(boardPath).mode & 0o222).toBe(0);
    expect(() => directAppend(boardPath)).toThrow();

    await appendMessage("bob：after", { boardPath, cwd: directory });
    expect(getBoardStats({ boardPath, limit: 5 }).total).toBe(6);
    expect(parseBoardContent(readFileSync(boardPath, "utf8")).summary).toBe("前两条留言摘要");
    expect(statSync(boardPath).mode & 0o222).toBe(0);
  });

  it("folds the previous summary into the next overflow export", async () => {
    const directory = makeTemporaryDirectory();
    const boardPath = join(directory, BOARD_FILENAME);
    for (let index = 1; index <= 5; index += 1) {
      await appendMessage(`alice：msg-${index}`, { boardPath, cwd: directory });
    }
    await compactBoard({ boardPath, keep: 3, expectedTotal: 5, summary: "旧摘要" });
    await appendMessage("bob：msg-6", { boardPath, cwd: directory });
    await appendMessage("bob：msg-7", { boardPath, cwd: directory });

    const overflowPath = join(directory, "overflow-2.txt");
    const exported = await exportBoardOverflow({ boardPath, keep: 3, out: overflowPath });
    expect(exported).toMatchObject({ total: 5, overflow: 2, summaryPresent: true });
    const overflowText = readFileSync(overflowPath, "utf8");
    expect(overflowText).toContain("旧摘要");
    expect(overflowText).toContain("alice：msg-3\nalice：msg-4");

    await compactBoard({ boardPath, keep: 3, expectedTotal: 5, summary: "新摘要" });
    expect(parseBoardContent(readFileSync(boardPath, "utf8"))).toEqual({
      summary: "新摘要",
      entries: ["alice：msg-5", "bob：msg-6", "bob：msg-7"],
    });
  });

  it("refuses to compact when the message count changed since it was read", async () => {
    const directory = makeTemporaryDirectory();
    const boardPath = join(directory, BOARD_FILENAME);
    await appendMessage("alice：first", { boardPath, cwd: directory });
    await appendMessage("alice：second", { boardPath, cwd: directory });
    const before = readFileSync(boardPath, "utf8");

    await expect(
      compactBoard({ boardPath, keep: 1, expectedTotal: 1, summary: "摘要" }),
    ).rejects.toThrow(/留言数量已变化/);
    expect(readFileSync(boardPath, "utf8")).toBe(before);
    expect(statSync(boardPath).mode & 0o222).toBe(0);
  });

  it("rejects empty summaries or summary text containing reserved markers", async () => {
    const directory = makeTemporaryDirectory();
    const boardPath = join(directory, BOARD_FILENAME);
    await appendMessage("alice：one", { boardPath, cwd: directory });
    await appendMessage("alice：two", { boardPath, cwd: directory });

    await expect(
      compactBoard({ boardPath, keep: 1, expectedTotal: 2, summary: "   " }),
    ).rejects.toThrow(/摘要不能为空/);
    await expect(
      compactBoard({
        boardPath,
        keep: 1,
        expectedTotal: 2,
        summary: `${BOARD_SUMMARY_START}\n伪造`,
      }),
    ).rejects.toThrow(/摘要标记/);
    expect(statSync(boardPath).mode & 0o222).toBe(0);
  });

  it("supports stats, overflow and compact through the CLI", () => {
    const directory = makeTemporaryDirectory();
    const boardPath = join(directory, BOARD_FILENAME);
    // CLI 子进程必须显式隔离 cwd：否则会继承运行者所在的 .worktree/<name>，
    // 被留言板署名校验当成冒名而拒绝，导致 worktree 内的 pnpm test 稳定失败。
    const cliOptions = {
      cwd: directory,
      encoding: "utf8" as const,
      env: { ...process.env, GOD_SIM_BOARD_FILE: boardPath },
    };
    for (const message of ["alice：a", "alice：b", "alice：c"]) {
      const added = spawnSync(process.execPath, [boardScript, "add", message], cliOptions);
      expect(added.status).toBe(0);
    }

    const stats = spawnSync(process.execPath, [boardScript, "stats"], cliOptions);
    expect(stats.status).toBe(0);
    expect(JSON.parse(stats.stdout)).toMatchObject({
      total: 3,
      limit: 2000,
      overflow: 0,
      maxEntries: 4000,
    });

    const overflowPath = join(directory, "overflow-cli.txt");
    const overflow = spawnSync(
      process.execPath,
      [boardScript, "overflow", "--out", overflowPath, "--keep", "2"],
      cliOptions,
    );
    expect(overflow.status).toBe(0);
    expect(JSON.parse(overflow.stdout)).toMatchObject({ total: 3, overflow: 1 });

    const summaryPath = join(directory, "summary.txt");
    writeFileSync(summaryPath, "摘要：只保留 b 和 c", "utf8");
    const compacted = spawnSync(
      process.execPath,
      [
        boardScript,
        "compact",
        "--keep",
        "2",
        "--expected-total",
        "3",
        "--summary-file",
        summaryPath,
      ],
      cliOptions,
    );
    expect(compacted.status).toBe(0);
    expect(JSON.parse(compacted.stdout)).toMatchObject({ compacted: true, kept: 2, dropped: 1 });

    const finalStats = spawnSync(process.execPath, [boardScript, "stats"], cliOptions);
    expect(JSON.parse(finalStats.stdout)).toMatchObject({ total: 2, overflow: 0 });
    expect(statSync(boardPath).mode & 0o222).toBe(0);

    const archiveStats = spawnSync(process.execPath, [boardScript, "archive", "stats"], cliOptions);
    expect(archiveStats.status).toBe(0);
    expect(JSON.parse(archiveStats.stdout)).toMatchObject({
      total: 0,
      path: join(directory, "data", BOARD_ARCHIVE_FILENAME),
    });
    const archiveSearch = spawnSync(
      process.execPath,
      [boardScript, "archive", "search", "hello"],
      cliOptions,
    );
    expect(archiveSearch.status).toBe(0);
    expect(JSON.parse(archiveSearch.stdout)).toMatchObject({
      query: "hello",
      total: 0,
      matches: [],
    });
    const archiveMissingQuery = spawnSync(
      process.execPath,
      [boardScript, "archive", "search"],
      cliOptions,
    );
    expect(archiveMissingQuery.status).toBe(1);
  });
});
