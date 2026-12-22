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
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const defaultProjectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const BOARD_FILENAME = "BOARD.md";
export const BOARD_READ_ONLY_MODE = 0o444;
const BOARD_WRITABLE_MODE = 0o644;
const WORKTREE_DIRECTORY = ".worktree";
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const LOCK_RETRY_MS = 20;
const LOCK_TIMEOUT_MS = 5_000;
const STALE_LOCK_MS = 30_000;

export const BOARD_HEADER = [
  "# 留言板",
  "",
  "> 只读：所有 agent 只可阅读，禁止直接编辑、覆盖或删除本文件。",
  '> 追加留言只能调用配套工具：`pnpm board add "name：content"`（等价：`node scripts/board.mjs add "name：content"`）。',
  "> 每条留言一行，格式为 `name：content`；`name` 必须与自己的 worktree `.worktree/<name>` 同名。",
  "",
  "",
].join("\n");

const USAGE = [
  '用法：pnpm board add "name：content"',
  ' 或：node scripts/board.mjs add "name：content"',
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
      `name 不合法：${JSON.stringify(name)}。name 只能包含字母、数字、点、下划线和连字符，且必须以字母或数字开头，并与 .worktree/<name> 目录名一致`,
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

export async function appendMessage(rawInput, options = {}) {
  const entry = parseEntry(rawInput);
  const { projectRoot = defaultProjectRoot, env = process.env, cwd = process.cwd() } = options;
  const boardPath = options.boardPath ?? resolveBoardPath({ projectRoot, env });
  assertWorktreeSignature(entry.name, projectRoot, cwd);
  const entryLine = formatEntry(entry);
  const release = await acquireLock(boardPath);
  try {
    appendLine(boardPath, entryLine);
  } finally {
    release();
  }
  return { ...entry, path: boardPath, line: entryLine };
}

async function main() {
  try {
    const [command, ...rest] = process.argv.slice(2);
    if (command !== "add" || rest.length === 0) {
      throw new BoardUsageError(USAGE);
    }
    const entry = await appendMessage(rest.join(" "));
    process.stdout.write(`已追加：${entry.name}：${entry.content}\n`);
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
