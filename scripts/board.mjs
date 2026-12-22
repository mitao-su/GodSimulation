import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const defaultProjectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const BOARD_FILENAME = "BOARD.md";
export const BOARD_ARCHIVE_FILENAME = "board-archive.sqlite";
export const BOARD_READ_ONLY_MODE = 0o444;
const BOARD_WRITABLE_MODE = 0o644;
const WORKTREE_DIRECTORY = ".worktree";
const NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u;
const LOCK_RETRY_MS = 20;
const LOCK_TIMEOUT_MS = 5_000;
const STALE_LOCK_MS = 30_000;
export const BOARD_RETAIN_LIMIT = 2000;
export const BOARD_MAX_ENTRIES = 4000;
export const BOARD_SUMMARY_START = "<!-- board-summary:start -->";
export const BOARD_SUMMARY_END = "<!-- board-summary:end -->";
const MAX_SUMMARY_CHARS = 20_000;
const SUMMARY_SECTION_HEADING = "## 历史摘要（更早留言已压缩）";
const MESSAGE_SECTION_HEADING = "## 留言";
const ARCHIVE_TABLE_NAME = "archived_messages";
const ARCHIVE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ${ARCHIVE_TABLE_NAME} (`,
  "  id INTEGER PRIMARY KEY AUTOINCREMENT,",
  "  archived_at TEXT NOT NULL,",
  "  entry TEXT NOT NULL,",
  "  reason TEXT NOT NULL",
  ");",
  `CREATE INDEX IF NOT EXISTS idx_${ARCHIVE_TABLE_NAME}_entry ON ${ARCHIVE_TABLE_NAME} (entry);`,
].join("\n");

export const BOARD_HEADER = [
  "# 留言板",
  "",
  "> 只读：所有 agent 只可阅读，禁止直接编辑、覆盖或删除本文件。",
  '> 追加留言只能调用配套工具：`pnpm board add "name：content"`（等价：`node scripts/board.mjs add "name：content"`）。',
  "> 每条留言一行，格式为 `name：content`；`name` 必须与自己的 worktree `.worktree/<name>` 同名。",
  "> 被 4000 条队列上限顶掉的留言会入档到主工作树 `data/board-archive.sqlite`，可只读查询：`pnpm board archive search <关键词> [--limit N]` / `pnpm board archive stats`。",
  "",
  "",
].join("\n");

const USAGE = [
  '用法：pnpm board add "name：content"',
  ' 或：node scripts/board.mjs add "name：content"',
  "查询归档：node scripts/board.mjs archive search <关键词> [--limit 50]",
  "          node scripts/board.mjs archive stats",
  "维护：node scripts/board.mjs stats",
  "      node scripts/board.mjs overflow --out <临时文件>",
  "      node scripts/board.mjs compact --expected-total <条数> --summary-file <摘要文件> [--keep 2000]",
  "",
  `add 自带队列上限：追加后若留言超过 ${BOARD_MAX_ENTRIES} 条，会自动顶掉最早的留言（保留最近 ${BOARD_MAX_ENTRIES} 条）。`,
].join("\n");

export class BoardUsageError extends Error {}
export class BoardEntryError extends Error {}

export function parseEntry(rawInput) {
  if (typeof rawInput !== "string" || rawInput.trim().length === 0) {
    throw new BoardEntryError("留言不能为空，格式必须为 name：content");
  }
  if (rawInput.includes("\n") || rawInput.includes("\r")) {
    throw new BoardEntryError("留言必须为单行，不能包含换行符");
  }
  const separatorIndexes = [rawInput.indexOf("："), rawInput.indexOf(":")].filter(
    (index) => index >= 0,
  );
  if (separatorIndexes.length === 0) {
    throw new BoardEntryError(
      "留言格式必须为 name：content（name 与 content 之间用全角“：”或半角“:”分隔）",
    );
  }
  const separatorIndex = Math.min(...separatorIndexes);
  const name = rawInput.slice(0, separatorIndex).trim();
  const content = rawInput.slice(separatorIndex + 1).trim();
  if (!NAME_PATTERN.test(name)) {
    throw new BoardEntryError(
      `name 不合法：${JSON.stringify(name)}。name 只能包含字母（含中文等 Unicode 字母）、数字、点、下划线和连字符，且必须以字母或数字开头；worktree 内留言时须与 .worktree/<name> 目录名一致`,
    );
  }
  if (content.length === 0) {
    throw new BoardEntryError("content 不能为空");
  }
  return { name, content };
}

export function formatEntry({ name, content }) {
  return `${name}：${content}\n`;
}

/**
 * 定位主工作树根目录：从任意（链接）worktree 出发，用 git common dir 反推主仓库根，
 * 保证所有 agent 的留言都落到主工作树根的唯一 BOARD.md，而不是各自 worktree 里的副本。
 */
export function resolveMainRoot(projectRoot = defaultProjectRoot) {
  let output;
  try {
    output = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: projectRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    const stderr =
      typeof error === "object" && error !== null && "stderr" in error && typeof error.stderr === "string"
        ? error.stderr.trim()
        : "";
    const detail = stderr.length > 0 ? stderr : String(error instanceof Error ? error.message : error);
    throw new Error(`无法定位主工作树：git rev-parse --git-common-dir 失败（${detail}）`, {
      cause: error,
    });
  }
  if (output.length === 0) {
    throw new Error("无法定位主工作树：git rev-parse --git-common-dir 返回空路径");
  }
  return dirname(resolve(projectRoot, output));
}

export function resolveBoardPath(options = {}) {
  const { projectRoot = defaultProjectRoot, env = process.env } = options;
  const override = env.GOD_SIM_BOARD_FILE;
  if (typeof override === "string" && override.trim().length > 0) {
    return resolve(override);
  }
  return join(resolveMainRoot(projectRoot), BOARD_FILENAME);
}

/** 归档库默认放在 BOARD.md 同级的 data/board-archive.sqlite（data/ 已被 git 忽略）。 */
export function resolveBoardArchivePath(options = {}) {
  const { projectRoot = defaultProjectRoot, env = process.env } = options;
  const override = env.GOD_SIM_BOARD_ARCHIVE_FILE;
  if (typeof override === "string" && override.trim().length > 0) {
    return resolve(override);
  }
  const boardPath = options.boardPath ?? resolveBoardPath({ projectRoot, env });
  return join(dirname(resolve(boardPath)), "data", BOARD_ARCHIVE_FILENAME);
}

function canonicalPath(target) {
  try {
    return realpathSync.native(target);
  } catch {
    // 路径不存在或不可解析时退回字面路径，由后续比较处理
    return resolve(target);
  }
}

function assertWorktreeSignature(name, projectRoot, cwd) {
  const worktreeBase = join(resolveMainRoot(projectRoot), WORKTREE_DIRECTORY);
  if (!existsSync(worktreeBase)) return;
  // 统一 canonical 路径，避免 Windows 8.3 短路径、大小写或符号链接导致误判
  const relativeCwd = relative(canonicalPath(worktreeBase), canonicalPath(cwd));
  if (
    relativeCwd.length === 0 ||
    relativeCwd === ".." ||
    relativeCwd.startsWith(`..${sep}`) ||
    isAbsolute(relativeCwd)
  ) {
    return;
  }
  const [worktreeName] = relativeCwd.split(sep);
  if (worktreeName !== undefined && worktreeName !== name) {
    throw new BoardEntryError(
      `当前位于 .worktree/${worktreeName}，留言署名必须为 "${worktreeName}"，但收到 "${name}"`,
    );
  }
}

function sleep(ms) {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms);
  });
}

function lockPathFor(boardPath) {
  const digest = createHash("sha256").update(resolve(boardPath)).digest("hex").slice(0, 16);
  return join(tmpdir(), `god-sim-board-${digest}.lock`);
}

async function acquireLock(boardPath) {
  const lockPath = lockPathFor(boardPath);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeFileSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          unlinkSync(lockPath);
        } catch {
          // 锁文件已被外部清理时忽略释放失败
        }
      };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > STALE_LOCK_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        // 锁文件刚好被释放时直接重试
      }
      if (Date.now() > deadline) {
        throw new Error(`等待留言板写锁超时：${lockPath}`, { cause: error });
      }
      await sleep(LOCK_RETRY_MS);
    }
  }
}

export function ensureBoard(boardPath) {
  if (existsSync(boardPath)) return boardPath;
  mkdirSync(dirname(boardPath), { recursive: true });
  try {
    writeFileSync(boardPath, BOARD_HEADER, {
      encoding: "utf8",
      flag: "wx",
      mode: BOARD_WRITABLE_MODE,
    });
  } catch (error) {
    if (error.code === "EEXIST") return boardPath;
    throw error;
  }
  chmodSync(boardPath, BOARD_READ_ONLY_MODE);
  return boardPath;
}

function appendLine(boardPath, entryLine) {
  if (!existsSync(boardPath)) {
    mkdirSync(dirname(boardPath), { recursive: true });
    writeFileSync(boardPath, BOARD_HEADER + entryLine, {
      encoding: "utf8",
      mode: BOARD_WRITABLE_MODE,
    });
    chmodSync(boardPath, BOARD_READ_ONLY_MODE);
    return;
  }
  const existing = readFileSync(boardPath, "utf8");
  const payload =
    existing.length === 0
      ? BOARD_HEADER + entryLine
      : `${existing.endsWith("\n") ? "" : "\n"}${entryLine}`;
  // 留言板常态只读，仅在持锁窗口内临时恢复写权限，写完立即改回只读
  chmodSync(boardPath, BOARD_WRITABLE_MODE);
  try {
    appendFileSync(boardPath, payload, "utf8");
  } finally {
    chmodSync(boardPath, BOARD_READ_ONLY_MODE);
  }
}

function writeBoardAtomically(boardPath, rendered) {
  const temporaryPath = `${boardPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temporaryPath, rendered, { encoding: "utf8", mode: BOARD_WRITABLE_MODE });
  chmodSync(boardPath, BOARD_WRITABLE_MODE);
  try {
    renameSync(temporaryPath, boardPath);
  } catch (error) {
    try {
      unlinkSync(temporaryPath);
    } catch {
      // 临时文件可能已被清理，忽略
    }
    chmodSync(boardPath, BOARD_READ_ONLY_MODE);
    throw error;
  }
  chmodSync(boardPath, BOARD_READ_ONLY_MODE);
}

/**
 * 把被队列上限顶掉的留言写入 SQLite 归档库（只追加）。
 * 写入前临时恢复写权限，写入后恢复只读；归档失败会抛错，调用方不得继续丢弃留言。
 */
async function insertArchivedEntries(archivePath, entries, reason) {
  if (entries.length === 0) return 0;
  const { DatabaseSync } = await import("node:sqlite");
  mkdirSync(dirname(archivePath), { recursive: true });
  if (existsSync(archivePath)) chmodSync(archivePath, BOARD_WRITABLE_MODE);
  let db;
  try {
    db = new DatabaseSync(archivePath);
    db.exec(ARCHIVE_SCHEMA);
    const insert = db.prepare(
      `INSERT INTO ${ARCHIVE_TABLE_NAME} (archived_at, entry, reason) VALUES (?, ?, ?)`,
    );
    const archivedAt = new Date().toISOString();
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const entry of entries) insert.run(archivedAt, entry, reason);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return entries.length;
  } finally {
    try {
      db?.close();
    } catch {
      // 已关闭或创建失败时忽略
    }
    try {
      chmodSync(archivePath, BOARD_READ_ONLY_MODE);
    } catch {
      // 文件可能尚未创建成功，忽略
    }
  }
}

function archiveTableExists(db) {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(ARCHIVE_TABLE_NAME);
  return row !== undefined;
}

/** 只读查询归档库统计（任何 agent 都可调用）。 */
export async function getBoardArchiveStats(options = {}) {
  const archivePath = resolveBoardArchivePath(options);
  if (!existsSync(archivePath)) {
    return { total: 0, path: archivePath, firstArchivedAt: null, lastArchivedAt: null };
  }
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(archivePath, { readOnly: true });
  try {
    if (!archiveTableExists(db)) {
      return { total: 0, path: archivePath, firstArchivedAt: null, lastArchivedAt: null };
    }
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count, MIN(archived_at) AS firstArchivedAt, MAX(archived_at) AS lastArchivedAt FROM ${ARCHIVE_TABLE_NAME}`,
      )
      .get();
    return {
      total: Number(row.count),
      path: archivePath,
      firstArchivedAt: row.firstArchivedAt ?? null,
      lastArchivedAt: row.lastArchivedAt ?? null,
    };
  } finally {
    db.close();
  }
}

/** 只读检索归档留言：按空白分词，多个词按 AND 匹配，按归档顺序倒序返回。 */
export async function searchBoardArchive(query, options = {}) {
  const keyword = typeof query === "string" ? query.trim() : "";
  if (keyword.length === 0) {
    throw new BoardUsageError("archive search 需要关键词");
  }
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new BoardUsageError("limit 必须是正整数");
  }
  const archivePath = resolveBoardArchivePath(options);
  if (!existsSync(archivePath)) {
    return { query: keyword, limit, total: 0, matches: [], path: archivePath };
  }
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(archivePath, { readOnly: true });
  try {
    if (!archiveTableExists(db)) {
      return { query: keyword, limit, total: 0, matches: [], path: archivePath };
    }
    const tokens = keyword.split(/\s+/u).filter((token) => token.length > 0);
    const whereClause = tokens.map(() => "entry LIKE ? ESCAPE '\\'").join(" AND ");
    const patterns = tokens.map((token) => `%${token.replace(/[\\%_]/gu, (match) => `\\${match}`)}%`);
    const totalRow = db
      .prepare(`SELECT COUNT(*) AS count FROM ${ARCHIVE_TABLE_NAME} WHERE ${whereClause}`)
      .get(...patterns);
    const rows = db
      .prepare(
        `SELECT id, archived_at, entry, reason FROM ${ARCHIVE_TABLE_NAME} WHERE ${whereClause} ORDER BY id DESC LIMIT ?`,
      )
      .all(...patterns, limit);
    return {
      query: keyword,
      limit,
      total: Number(totalRow.count),
      matches: rows.map((row) => ({
        id: Number(row.id),
        archivedAt: String(row.archived_at),
        entry: String(row.entry),
        reason: String(row.reason),
      })),
      path: archivePath,
    };
  } finally {
    db.close();
  }
}

/**
 * 追加留言；当留言条数超过 maxEntries 时像队列一样顶掉最早的留言，
 * 只保留最近 maxEntries 条（已有历史摘要保持不变）。被顶掉的留言先写入归档库，
 * 归档失败则中止追加，避免丢失内容。返回被顶掉的条数。
 */
async function appendEntryWithLimit(boardPath, entryLine, { maxEntries, archivePath }) {
  if (!existsSync(boardPath)) {
    appendLine(boardPath, entryLine);
    return 0;
  }
  const existing = readFileSync(boardPath, "utf8");
  if (existing.length === 0) {
    appendLine(boardPath, entryLine);
    return 0;
  }
  const parsed = parseBoardContent(existing);
  const entries = [...parsed.entries, entryLine.replace(/\r?\n$/u, "")];
  const dropped = Math.max(0, entries.length - maxEntries);
  if (dropped === 0) {
    appendLine(boardPath, entryLine);
    return 0;
  }
  await insertArchivedEntries(archivePath, entries.slice(0, dropped), "add-cap");
  const rendered = renderBoardContent({
    summary: parsed.summary,
    entries: entries.slice(-maxEntries),
  });
  writeBoardAtomically(boardPath, rendered);
  return dropped;
}

export async function appendMessage(rawInput, options = {}) {
  const entry = parseEntry(rawInput);
  const { projectRoot = defaultProjectRoot, env = process.env, cwd = process.cwd() } = options;
  const boardPath = options.boardPath ?? resolveBoardPath({ projectRoot, env });
  const archivePath =
    options.archivePath ?? resolveBoardArchivePath({ projectRoot, env, boardPath });
  const maxEntries = options.maxEntries ?? BOARD_MAX_ENTRIES;
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new BoardUsageError("maxEntries 必须是正整数");
  }
  assertWorktreeSignature(entry.name, projectRoot, cwd);
  const entryLine = formatEntry(entry);
  const release = await acquireLock(boardPath);
  let dropped;
  try {
    dropped = await appendEntryWithLimit(boardPath, entryLine, { maxEntries, archivePath });
  } finally {
    release();
  }
  return { ...entry, path: boardPath, line: entryLine, dropped };
}

function stripBoardHeader(content) {
  if (content.startsWith(BOARD_HEADER)) return content.slice(BOARD_HEADER.length);
  const lines = content.split(/\r?\n/u);
  if (lines[0]?.trim() !== "# 留言板") return content;
  let index = 0;
  while (
    index < lines.length &&
    (lines[index].startsWith("#") || lines[index].startsWith(">"))
  ) {
    index += 1;
  }
  while (index < lines.length && lines[index].trim().length === 0) {
    index += 1;
  }
  return lines.slice(index).join("\n");
}

export function parseBoardContent(content) {
  const lines = stripBoardHeader(content).split(/\r?\n/u);
  let summary = null;
  let inSummary = false;
  const summaryLines = [];
  const entries = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === BOARD_SUMMARY_START) {
      inSummary = true;
      summaryLines.length = 0;
      continue;
    }
    if (trimmed === BOARD_SUMMARY_END) {
      inSummary = false;
      summary = summaryLines.join("\n").trim();
      continue;
    }
    if (inSummary) {
      summaryLines.push(line);
      continue;
    }
    if (trimmed.length === 0) continue;
    if (trimmed === MESSAGE_SECTION_HEADING || trimmed.startsWith("## 历史摘要")) continue;
    entries.push(line.replace(/\s+$/u, ""));
  }
  return { summary, entries };
}

export function renderBoardContent({ summary = null, entries }) {
  const sections = [BOARD_HEADER];
  if (typeof summary === "string" && summary.length > 0) {
    sections.push(
      `${SUMMARY_SECTION_HEADING}\n\n`,
      `${BOARD_SUMMARY_START}\n${summary}\n${BOARD_SUMMARY_END}\n\n`,
      `${MESSAGE_SECTION_HEADING}\n\n`,
    );
  }
  if (entries.length > 0) {
    sections.push(`${entries.join("\n")}\n`);
  }
  return sections.join("");
}

function normalizeSummary(summary) {
  if (typeof summary !== "string" || summary.trim().length === 0) {
    throw new BoardEntryError("摘要不能为空");
  }
  const normalized = summary.replace(/\r\n?/gu, "\n").trim();
  if (normalized.includes(BOARD_SUMMARY_START) || normalized.includes(BOARD_SUMMARY_END)) {
    throw new BoardEntryError("摘要不能包含摘要标记");
  }
  if (normalized.length > MAX_SUMMARY_CHARS) {
    throw new BoardEntryError(`摘要过长：${normalized.length} 字符，最多 ${MAX_SUMMARY_CHARS}`);
  }
  return normalized;
}

function parsePositiveInteger(rawValue, label) {
  if (!/^[1-9][0-9]*$/u.test(rawValue ?? "")) {
    throw new BoardUsageError(`${label} 必须是正整数：${JSON.stringify(rawValue)}`);
  }
  return Number.parseInt(rawValue, 10);
}

function parseNonNegativeInteger(rawValue, label) {
  if (!/^(0|[1-9][0-9]*)$/u.test(rawValue ?? "")) {
    throw new BoardUsageError(`${label} 必须是非负整数：${JSON.stringify(rawValue)}`);
  }
  return Number.parseInt(rawValue, 10);
}

function readBoardContent(boardPath) {
  if (!existsSync(boardPath)) return { summary: null, entries: [] };
  return parseBoardContent(readFileSync(boardPath, "utf8"));
}

export function getBoardStats(options = {}) {
  const { projectRoot = defaultProjectRoot, env = process.env } = options;
  const boardPath = options.boardPath ?? resolveBoardPath({ projectRoot, env });
  const { summary, entries } = readBoardContent(boardPath);
  const limit = options.limit ?? BOARD_RETAIN_LIMIT;
  return {
    total: entries.length,
    limit,
    overflow: Math.max(0, entries.length - limit),
    maxEntries: BOARD_MAX_ENTRIES,
    summaryLength: summary === null ? 0 : summary.length,
  };
}

export async function exportBoardOverflow(options = {}) {
  if (typeof options.out !== "string" || options.out.trim().length === 0) {
    throw new BoardUsageError("overflow 需要 --out <临时文件>");
  }
  const { projectRoot = defaultProjectRoot, env = process.env } = options;
  const boardPath = options.boardPath ?? resolveBoardPath({ projectRoot, env });
  const limit = options.keep ?? BOARD_RETAIN_LIMIT;
  const outPath = resolve(options.out);
  const release = await acquireLock(boardPath);
  let total;
  let overflowEntries;
  let summary;
  try {
    const parsed = readBoardContent(boardPath);
    summary = parsed.summary;
    total = parsed.entries.length;
    overflowEntries = parsed.entries.slice(0, Math.max(0, total - limit));
  } finally {
    release();
  }
  const sections = [];
  if (typeof summary === "string" && summary.length > 0) {
    sections.push(`# 既有历史摘要\n\n${summary}\n\n`);
  }
  sections.push(
    `# 更早留言（共 ${overflowEntries.length} 条，将被压缩为摘要）\n\n${overflowEntries.join("\n")}\n`,
  );
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, sections.join(""), { encoding: "utf8", mode: 0o600 });
  return {
    total,
    limit,
    overflow: overflowEntries.length,
    out: outPath,
    summaryPresent: typeof summary === "string" && summary.length > 0,
  };
}

export async function compactBoard(options = {}) {
  const { projectRoot = defaultProjectRoot, env = process.env } = options;
  const boardPath = options.boardPath ?? resolveBoardPath({ projectRoot, env });
  const keep = options.keep ?? BOARD_RETAIN_LIMIT;
  const { expectedTotal } = options;
  if (!Number.isInteger(keep) || keep < 1) {
    throw new BoardUsageError("keep 必须是正整数");
  }
  if (!Number.isInteger(expectedTotal) || expectedTotal < 0) {
    throw new BoardUsageError("expectedTotal 必须是非负整数");
  }
  const release = await acquireLock(boardPath);
  try {
    const { entries } = readBoardContent(boardPath);
    if (entries.length !== expectedTotal) {
      throw new BoardEntryError(
        `留言数量已变化：预期 ${expectedTotal} 条，当前 ${entries.length} 条，请重新读取后再压缩`,
      );
    }
    if (entries.length <= keep) {
      return {
        compacted: false,
        total: entries.length,
        kept: entries.length,
        dropped: 0,
        path: boardPath,
      };
    }
    const summary = normalizeSummary(options.summary);
    const dropped = entries.length - keep;
    const keptEntries = entries.slice(-keep);
    const rendered = renderBoardContent({ summary, entries: keptEntries });
    writeBoardAtomically(boardPath, rendered);
    return {
      compacted: true,
      total: entries.length,
      kept: keptEntries.length,
      dropped,
      path: boardPath,
    };
  } finally {
    release();
  }
}

function parseFlags(args) {
  const allowed = new Set(["out", "keep", "expected-total", "summary-file"]);
  const flags = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    if (!flag.startsWith("--") || !allowed.has(flag.slice(2))) {
      throw new BoardUsageError(`未知参数：${flag}\n${USAGE}`);
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new BoardUsageError(`参数缺少值：${flag}\n${USAGE}`);
    }
    flags.set(flag.slice(2), value);
  }
  return flags;
}

async function runMaintenanceCommand(command, args) {
  const flags = parseFlags(args);
  if (command === "overflow") {
    const result = await exportBoardOverflow({
      out: flags.get("out"),
      keep: flags.has("keep") ? parsePositiveInteger(flags.get("keep"), "keep") : undefined,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (flags.has("out")) throw new BoardUsageError(`compact 不支持 --out\n${USAGE}`);
  const expectedTotal = parseNonNegativeInteger(flags.get("expected-total"), "expected-total");
  const summaryFile = flags.get("summary-file");
  if (summaryFile === undefined) throw new BoardUsageError(`缺少 --summary-file\n${USAGE}`);
  const summary = readFileSync(resolve(summaryFile), "utf8");
  const keep = flags.has("keep") ? parsePositiveInteger(flags.get("keep"), "keep") : undefined;
  const result = await compactBoard({ summary, keep, expectedTotal });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function runArchiveCommand(args) {
  const [subcommand, ...rest] = args;
  if (subcommand === "stats") {
    if (rest.length > 0) throw new BoardUsageError(USAGE);
    process.stdout.write(`${JSON.stringify(await getBoardArchiveStats())}\n`);
    return;
  }
  if (subcommand === "search") {
    const words = [];
    let limit;
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index];
      if (arg === "--limit") {
        const value = rest[index + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new BoardUsageError(`参数缺少值：--limit\n${USAGE}`);
        }
        limit = parsePositiveInteger(value, "limit");
        index += 1;
      } else if (arg.startsWith("--")) {
        throw new BoardUsageError(`未知参数：${arg}\n${USAGE}`);
      } else {
        words.push(arg);
      }
    }
    const query = words.join(" ").trim();
    if (query.length === 0) throw new BoardUsageError(`archive search 需要关键词\n${USAGE}`);
    process.stdout.write(`${JSON.stringify(await searchBoardArchive(query, { limit }))}\n`);
    return;
  }
  throw new BoardUsageError(USAGE);
}

async function main() {
  try {
    const [command, ...rest] = process.argv.slice(2);
    if (command === "add") {
      if (rest.length === 0) throw new BoardUsageError(USAGE);
      const entry = await appendMessage(rest.join(" "));
      const droppedNote =
        entry.dropped > 0 ? `（留言板超过 ${BOARD_MAX_ENTRIES} 条上限，已顶掉最早的 ${entry.dropped} 条并归档到 data/${BOARD_ARCHIVE_FILENAME}）` : "";
      process.stdout.write(`已追加：${entry.name}：${entry.content}${droppedNote}\n`);
      return;
    }
    if (command === "archive") {
      await runArchiveCommand(rest);
      return;
    }
    if (command === "stats") {
      if (rest.length > 0) throw new BoardUsageError(USAGE);
      process.stdout.write(`${JSON.stringify(getBoardStats())}\n`);
      return;
    }
    if (command === "overflow" || command === "compact") {
      await runMaintenanceCommand(command, rest);
      return;
    }
    throw new BoardUsageError(USAGE);
  } catch (error) {
    if (error instanceof BoardUsageError || error instanceof BoardEntryError) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main();
}
