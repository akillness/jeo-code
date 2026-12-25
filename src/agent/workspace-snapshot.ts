/**
 * Host-side workspace fingerprint. The engine brackets bash/computer calls with two snapshots and
 * counts the call as a mutation only when they differ (workspaceSnapshotChanged). A snapshot that
 * cannot be taken is `ok:false` and always counts as a mutation (safe side): an unreadable ROOT, the
 * entry/time caps, and any readdir/lstat/readlink error not listed under "degraded" below.
 *
 * Entry strings folded into an order-independent digest:
 * - directory: `d:<rel>` (presence only; directory mtimes are ignored so creating an excluded
 *   child such as `.jeo/` or `node_modules/` never counts)
 * - file/link/other: `<f|l|o>:<rel>:<size>:<mtimeNs>:<ctimeNs>:<ino>` from lstat (never followed)
 *   - link: `:t<readlink target>`
 *   - regular file with mtime >= anchor - racyWindowMs: `:h<wyhash(content)>` (racy-clean guard
 *     against coarse timestamps; the after-snapshot reuses the before-snapshot's anchor)
 *   - FIFO/socket/device: stat only, never opened
 *
 * Degraded entries keep the snapshot `ok:true`; `degraded` counts them. Both cases lose nothing
 * attributable to a command, so they must not make every bash call look mutating:
 * - a NON-root directory whose listing is denied (EACCES/EPERM): it is keyed
 *   `u:<rel>:<mode>:<ctimeNs>:<ino>` (lstat of the directory itself) instead of `d:<rel>` (replacing
 *   it in the digest and the path map) and its children are skipped. A same-user process CAN change
 *   such a directory (chmod it open, write, chmod it shut), but every entry creation/removal/rename
 *   inside it and every chmod updates the directory's own ctime, and the mode is recorded, so the
 *   marker flips; so does becoming listable. ENOENT/ENOTDIR (vanished) is skipped as before; any
 *   other readdir code stays a failure. Residual, verified only for the cases above: a change that
 *   leaves mode, ctime and inode identical (e.g. a rewrite of an existing child's CONTENT inside a
 *   `-wx` directory does not touch the directory's ctime) is not seen.
 * - a racy regular file that is over racyMaxFileBytes, would push the hashed total over
 *   racyMaxTotalBytes, cannot be opened/read, or changes while being read: stat-only fingerprint plus
 *   `:x` (unhashed). Racy files are hashed after the walk in path order, first-fit against the total
 *   budget, so the before and after snapshots of an unchanged workspace hash the same files.
 *   Residual risk: a same-size rewrite of such a file inside one timestamp tick of the bracket anchor
 *   goes unseen. Nanosecond mtime/ctime (APFS, ext4) make that negligible; files within the caps are
 *   still content-hashed.
 */
import * as fs from "node:fs/promises";
import { constants, realpathSync } from "node:fs";
import type { BigIntStats, Dirent } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export interface WorkspaceSnapshotLimits {
  /** Max fingerprinted entries (files+dirs+links) before giving up (counts as a mutation). */
  maxEntries: number;
  /** Wall-clock budget per snapshot (ms). */
  maxMs: number;
  /** Files with mtime within this window of the snapshot start are content-hashed too. */
  racyWindowMs: number;
  /** Per-file and per-snapshot byte caps for racy content hashing. A file over either cap is not
   *  hashed: it degrades to a stat-only `:x` entry (the total bounds hashing work, first-fit). */
  racyMaxFileBytes: number;
  racyMaxTotalBytes: number;
}

export const WORKSPACE_SNAPSHOT_LIMITS: Readonly<WorkspaceSnapshotLimits> = Object.freeze({
  maxEntries: 50_000,
  maxMs: 2_000,
  racyWindowMs: 2_000,
  racyMaxFileBytes: 1024 * 1024,
  racyMaxTotalBytes: 8 * 1024 * 1024,
});

/** Directory NAMES skipped at any depth: VCS metadata, agent/indexer runtime state, dependency stores, build caches, and OS metadata. */
export const WORKSPACE_SNAPSHOT_EXCLUDED_DIRS: ReadonlySet<string> = new Set([
  ".git", ".hg", ".svn", ".jj", ".sl",
  ".jeo", ".omc", ".omx", ".gjc",
  ".zvec-grep", ".zvec", ".mex", ".harness2", ".serena", ".ouroboros", ".semble", ".jev", ".jeopi",
  ".second-brain", ".state", ".aside", ".context-mode", ".beads", ".memsearch", ".kiri", ".rtk",
  ".claude-flow", ".pi", ".opencode", ".codex", ".aider.tags.cache.v3", ".aider.tags.cache.v4",
  "node_modules", ".pnpm-store", ".yarn", ".venv", "venv", "Pods", ".dart_tool", ".pub-cache",
  "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".nox", ".hypothesis",
  ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", ".cache", ".nyc_output",
  ".gradle", ".zig-cache", "DerivedData", ".angular", ".vite", "target",
  ".direnv", ".terraform", ".metals", ".bloop", ".bsp",
  "Library", "Temp", "Obj",
  ".Spotlight-V100", ".fseventsd", ".Trashes", ".Trash", "$RECYCLE.BIN", "System Volume Information",
]);

/** Ephemeral runtime subdirs ignored ONLY when nested under a dot-directory (e.g. `.custom-tool/locks/daemon.json`). */
const DOTDIR_RUNTIME_SUBDIRS: ReadonlySet<string> = new Set([
  "locks", "lock", "cache", "caches", "tmp", "temp", "logs", "traces", "run", "sockets", "state", "pid", "pids", "wal",
]);

const EXCLUDED_SNAPSHOT_FILE_NAMES: ReadonlySet<string> = new Set([
  ".ds_store", "thumbs.db", "desktop.ini",
]);

/** Dependency lockfiles that must stay tracked even if placed inside a dot-directory. */
const PROJECT_DEPENDENCY_LOCKFILES: ReadonlySet<string> = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb",
  "cargo.lock", "uv.lock", "poetry.lock", "gemfile.lock", "composer.lock", "flake.lock", "podfile.lock",
]);

const isDotDirSegment = (seg: string): boolean => seg.startsWith(".") && seg !== "." && seg !== "..";

const hasDotParentDir = (rel: string): boolean => {
  const parts = rel.replace(/\\/g, "/").split("/").filter(Boolean);
  for (let i = 0; i < parts.length - 1; i++) {
    if (isDotDirSegment(parts[i]!)) return true;
  }
  return false;
};

/** True when a directory entry should be excluded from workspace snapshots. */
export function isExcludedSnapshotDir(rel: string, name: string, inHiddenDir = false): boolean {
  if (WORKSPACE_SNAPSHOT_EXCLUDED_DIRS.has(name)) return true;
  if (!DOTDIR_RUNTIME_SUBDIRS.has(name)) return false;
  return inHiddenDir || hasDotParentDir(rel);
}

/** True when a non-symlink file is ambient OS/SQLite/editor-lock/IDE-focus or dot-dir daemon churn. */
export function isExcludedSnapshotFile(rel: string, name: string, inHiddenDir = false): boolean {
  const lower = name.toLowerCase();
  if (EXCLUDED_SNAPSHOT_FILE_NAMES.has(lower)) return true;
  if (name.startsWith("._") && name.length > 2) return true;
  if (/\.(?:db|sqlite|sqlite3)-(?:wal|shm|journal)$/i.test(name)) return true;
  if (/\.duckdb\.(?:wal|tmp)$/i.test(name) || /\.lmdb-lock$/i.test(name) || /-lock\.mdb$/i.test(name)) return true;
  if (/\.sw[pon]$/i.test(name) || name.startsWith("~$") || name.startsWith(".#") || (name.startsWith("#") && name.endsWith("#") && name.length > 2)) return true;
  const norm = rel.replace(/\\/g, "/");
  if (/(?:^|\/)\.obsidian\/workspace(?:-mobile)?\.json$/i.test(norm)) return true;
  if (/(?:^|\/)\.idea\/workspace\.xml$/i.test(norm)) return true;
  if ((inHiddenDir || hasDotParentDir(norm)) && !PROJECT_DEPENDENCY_LOCKFILES.has(lower)) {
    if (lower === "daemon.json" || lower === "heartbeat.json" || /\.(?:pid|sock|lck|lock)$/i.test(lower)) {
      return true;
    }
  }
  return false;
}

/** True when a relative path (directory or file) falls under snapshot exclusions. */
export function isExcludedSnapshotPath(rel: string, isDir = false): boolean {
  const segs = rel.replace(/\\/g, "/").split("/").filter(Boolean);
  if (segs.length === 0) return false;
  const dirSegs = isDir ? segs : segs.slice(0, -1);
  let sawDotDir = false;
  for (const seg of dirSegs) {
    if (WORKSPACE_SNAPSHOT_EXCLUDED_DIRS.has(seg)) return true;
    if (sawDotDir && DOTDIR_RUNTIME_SUBDIRS.has(seg)) return true;
    if (isDotDirSegment(seg)) sawDotDir = true;
  }
  if (!isDir) return isExcludedSnapshotFile(rel, segs[segs.length - 1]!, sawDotDir);
  return false;
}

export type WorkspaceSnapshot =
  | {
      ok: true; digest: bigint; entries: number; elapsedMs: number; startedAtMs: number;
      /** Entries recorded without full fidelity (unlistable directory, unhashed racy file). */
      degraded?: number;
      /** Relative path -> entry fingerprint, so a mismatch can name WHICH paths changed
       *  (`snapshotChangedPaths`). Optional so hand-built snapshots and mocks stay valid. */
      paths?: ReadonlyMap<string, bigint>;
      /** Measurement strategy that produced this snapshot (internal fast-path hint). */
      mode?: "walk" | "git";
    }
  | { ok: false; reason: "error" | "cap"; detail: string };
/** `racySinceMs`: anchor for the racy content-hash predicate. The engine passes the BEFORE snapshot's
 *  `startedAtMs` to the AFTER snapshot so both sides hash exactly the same set of unchanged files. */
export type WorkspaceSnapshotter = (cwd: string, racySinceMs?: number) => Promise<WorkspaceSnapshot>;

type Failure = Extract<WorkspaceSnapshot, { ok: false }>;

/** Carries the first failure out of the concurrent walk. */
class SnapshotStop extends Error {
  constructor(readonly result: Failure) { super(result.detail); }
}

const CONCURRENCY = 64;
const DIGEST_MASK = 0xffff_ffff_ffff_ffffn;
/** Never follow a link swapped in after lstat, and never block on a FIFO swapped in after lstat. */
const RACY_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);
/** A child removed mid-walk: skipped, since a real deletion still changes the digest. */
const vanished = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};
const stop = (reason: Failure["reason"], detail: string): never => { throw new SnapshotStop({ ok: false, reason, detail }); };

async function chunked<T>(items: readonly T[], run: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += CONCURRENCY) await Promise.all(items.slice(i, i + CONCURRENCY).map(run));
}

interface Dir { rel: string; abs: string }
interface Leaf extends Dir { dirent: Dirent }
/** A racy file waiting for the post-walk hashing pass. */
interface RacyCandidate { leaf: Leaf; stat: BigIntStats; entry: string; hashable: boolean }
/** Bounded content hash of a regular file. `"gone"`: vanished before open. `"unhashed"`: any other failure. */
async function racyHashFile(abs: string, stat: BigIntStats): Promise<bigint | "gone" | "unhashed"> {
  const size = Number(stat.size);
  let handle: FileHandle;
  try { handle = await fs.open(abs, RACY_OPEN_FLAGS); }
  catch (error) { return vanished(error) ? "gone" : "unhashed"; }
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev) return "unhashed";
    // One spare byte detects growth after lstat without reading past the cap.
    const buffer = new Uint8Array(size + 1);
    let read = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
      if (read > size) return "unhashed";
    }
    return Bun.hash.wyhash(buffer.subarray(0, read));
  } catch {
    return "unhashed";
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function snapshotWorkspace(
  cwd: string,
  limits: WorkspaceSnapshotLimits = WORKSPACE_SNAPSHOT_LIMITS,
  racySinceMs?: number,
  inHiddenDir = false,
  relPrefix = "",
): Promise<WorkspaceSnapshot> {
  const startedAtMs = Date.now();
  const startedAt = performance.now();
  const anchorMs = racySinceMs !== undefined && Number.isFinite(racySinceMs) ? racySinceMs : startedAtMs;
  const racyThresholdNs = BigInt(Math.floor(anchorMs - limits.racyWindowMs)) * 1_000_000n;
  let digest = 0n;
  let entries = 0;
  let degraded = 0;

  const paths = new Map<string, bigint>();
  // Track dot-dirs separately so empty dot-dir containers (whether pre-existing empty or
  // containing only excluded ambient runtime children such as `.custom-tool/locks/daemon.json`
  // or `.obsidian/workspace.json`) are pruned consistently on both sides of a snapshot bracket.
  // Non-dot empty dirs (e.g. `mkdir empty`) and unreadable `u:` dirs stay recorded.
  const recordedDirs = new Set<string>();
  const unreadableDirs = new Set<string>();
  const parentRelOf = (rel: string): string => {
    const slash = rel.lastIndexOf("/");
    return slash === -1 ? "" : rel.slice(0, slash);
  };
  const record = (entry: string, rel: string): void => {
    const hash = BigInt(Bun.hash.wyhash(entry));
    // A path recorded twice (the `u:` marker over its directory's `d:` entry) replaces the first, so
    // digest stays the sum of the path map. BigInt `&` on a negative value wraps as two's complement.
    digest = (digest - (paths.get(rel) ?? 0n) + hash) & DIGEST_MASK;
    paths.set(rel, hash);
  };
  const unrecord = (rel: string): void => {
    const prev = paths.get(rel);
    if (prev === undefined) return;
    digest = (digest - prev) & DIGEST_MASK;
    paths.delete(rel);
    entries -= 1;
  };
  const checkCaps = (): void => {
    if (entries > limits.maxEntries) stop("cap", `workspace has more than ${limits.maxEntries} entries`);
    if (performance.now() - startedAt > limits.maxMs) stop("cap", `workspace snapshot exceeded ${limits.maxMs} ms`);
  };
  /** Racy files are collected during the walk and hashed afterwards in path order (see header). */
  const racy: RacyCandidate[] = [];
  const hashRacy = async (): Promise<void> => {
    racy.sort((a, b) => (a.leaf.rel < b.leaf.rel ? -1 : 1));
    let racyBytes = 0;
    for (const candidate of racy) {
      const size = Number(candidate.stat.size);
      candidate.hashable = size <= limits.racyMaxFileBytes && racyBytes + size <= limits.racyMaxTotalBytes;
      if (candidate.hashable) racyBytes += size;
    }
    await chunked(racy, async candidate => {
      checkCaps();
      const hash = candidate.hashable ? await racyHashFile(candidate.leaf.abs, candidate.stat) : "unhashed";
      if (hash === "gone") { entries -= 1; return; }
      if (hash === "unhashed") {
        degraded += 1;
        record(`${candidate.entry}:x`, candidate.leaf.rel);
        return;
      }
      record(`${candidate.entry}:h${hash}`, candidate.leaf.rel);
    });
  };

  const fingerprint = async (leaf: Leaf, queue: Dir[]): Promise<void> => {
    let stat: BigIntStats;
    try { stat = await fs.lstat(leaf.abs, { bigint: true }); }
    catch (error) {
      if (vanished(error)) { entries -= 1; return; }
      return stop("error", `cannot stat ${leaf.rel}: ${errorMessage(error)}`);
    }
    if (stat.isDirectory()) {
      // Unreported or raced dirent type: a real directory is never fingerprinted by metadata.
      const fullRel = relPrefix ? `${relPrefix}/${leaf.rel}` : leaf.rel;
      if (isExcludedSnapshotDir(fullRel, leaf.dirent.name, inHiddenDir)) {
        entries -= 1;
        return;
      }
      record(`d:${leaf.rel}`, leaf.rel);
      recordedDirs.add(leaf.rel);
      queue.push(leaf);
      return;
    }
    const fullRel = relPrefix ? `${relPrefix}/${leaf.rel}` : leaf.rel;
    if (!stat.isSymbolicLink() && isExcludedSnapshotFile(fullRel, leaf.dirent.name, inHiddenDir)) {
      entries -= 1;
      return;
    }
    const kind = stat.isSymbolicLink() ? "l" : stat.isFile() ? "f" : "o";
    let entry = `${kind}:${leaf.rel}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`;
    if (kind === "l") {
      try { entry += `:t${await fs.readlink(leaf.abs)}`; }
      catch (error) {
        if (vanished(error)) { entries -= 1; return; }
        return stop("error", `cannot read link ${leaf.rel}: ${errorMessage(error)}`);
      }
    } else if (kind === "f" && leaf.dirent.isFile() && stat.mtimeNs >= racyThresholdNs) {
      racy.push({ leaf, stat, entry, hashable: false });
      return;
    }
    record(entry, leaf.rel);
  };

  const list = async (dir: Dir, next: Dir[], leaves: Leaf[]): Promise<void> => {
    let dirents: Dirent[];
    try { dirents = await fs.readdir(dir.abs, { withFileTypes: true }); }
    catch (error) {
      if (dir.rel === "") return stop("error", `cannot read directory .: ${errorMessage(error)}`);
      if (vanished(error)) return;
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EACCES" || code === "EPERM") {
        // chmod-open/write/chmod-shut leaves the same mode but a newer ctime, so identity must be part of the marker.
        let stat: BigIntStats;
        try { stat = await fs.lstat(dir.abs, { bigint: true }); }
        catch (statError) {
          if (vanished(statError)) return;
          return stop("error", `cannot stat ${dir.rel}: ${errorMessage(statError)}`);
        }
        degraded += 1;
        unreadableDirs.add(dir.rel);
        record(`u:${dir.rel}:${stat.mode}:${stat.ctimeNs}:${stat.ino}`, dir.rel);
        return;
      }
      return stop("error", `cannot read directory ${dir.rel}: ${errorMessage(error)}`);
    }
    for (const dirent of dirents) {
      const rel = dir.rel ? `${dir.rel}/${dirent.name}` : dirent.name;
      const child: Leaf = { rel, abs: path.join(dir.abs, dirent.name), dirent };
      const fullRel = relPrefix ? `${relPrefix}/${rel}` : rel;
      if (dirent.isDirectory()) {
        if (isExcludedSnapshotDir(fullRel, dirent.name, inHiddenDir)) continue;
        entries += 1;
        record(`d:${rel}`, rel);
        recordedDirs.add(rel);
        next.push(child);
      } else {
        if (!dirent.isSymbolicLink() && isExcludedSnapshotFile(fullRel, dirent.name, inHiddenDir)) continue;
        entries += 1;
        leaves.push(child);
      }
    }
    checkCaps();
  };

  try {
    let root: BigIntStats;
    try { root = await fs.stat(cwd, { bigint: true }); }
    catch (error) { return { ok: false, reason: "error", detail: `cannot stat workspace root: ${errorMessage(error)}` }; }
    if (!root.isDirectory()) return { ok: false, reason: "error", detail: "workspace root is not a directory" };

    let level: Dir[] = [{ rel: "", abs: cwd }];
    while (level.length) {
      const next: Dir[] = [];
      for (let i = 0; i < level.length; i += CONCURRENCY) {
        const leaves: Leaf[] = [];
        await Promise.all(level.slice(i, i + CONCURRENCY).map(dir => list(dir, next, leaves)));
        await chunked(leaves, leaf => fingerprint(leaf, next));
        checkCaps();
      }
      level = next;
    }
    await hashRacy();
    if (recordedDirs.size > 0) {
      // Bottom-up prune empty dot-dir containers (monotonic across empty <-> excluded-only writes).
      const nonEmptyDirs = new Set<string>();
      const markAncestors = (rel: string) => {
        let cur = parentRelOf(rel);
        while (cur) {
          nonEmptyDirs.add(cur);
          cur = parentRelOf(cur);
        }
      };
      for (const rel of paths.keys()) {
        if (!recordedDirs.has(rel) || unreadableDirs.has(rel)) markAncestors(rel);
      }
      const candidates = [...recordedDirs].sort((a, b) => b.split("/").length - a.split("/").length);
      for (const dirRel of candidates) {
        if (nonEmptyDirs.has(dirRel) || unreadableDirs.has(dirRel)) {
          markAncestors(dirRel);
          continue;
        }
        const base = dirRel.slice(dirRel.lastIndexOf("/") + 1);
        const fullDirRel = relPrefix ? `${relPrefix}/${dirRel}` : dirRel;
        if (isDotDirSegment(base) || inHiddenDir || hasDotParentDir(fullDirRel)) {
          unrecord(dirRel);
        } else {
          markAncestors(dirRel);
        }
      }
    }
    checkCaps();
    return { ok: true, digest, entries, degraded, elapsedMs: performance.now() - startedAt, startedAtMs, paths };
  } catch (error) {
    if (error instanceof SnapshotStop) return error.result;
    return { ok: false, reason: "error", detail: errorMessage(error) };
  }
}
async function runGit(cwd: string, args: readonly string[], timeoutMs: number): Promise<{ exitCode: number; stdout: string } | null> {
  if (timeoutMs <= 0) return null;
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    proc = Bun.spawn(["git", "--no-optional-locks", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
    });
    const outPromise = proc.stdout && typeof proc.stdout !== "number"
      ? new Response(proc.stdout).text()
      : Promise.resolve("");
    const result = await Promise.race([
      Promise.all([proc.exited, outPromise]).then(([exitCode, stdout]) => ({ exitCode, stdout })),
      new Promise<null>(resolve => {
        timer = setTimeout(() => {
          timedOut = true;
          try { proc?.kill(); } catch { /* ignore */ }
          resolve(null);
        }, timeoutMs);
      }),
    ]);
    return timedOut ? null : result;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const gitTopCache = new Map<string, string>();
const promotedGitDirs = new Set<string>();
const ADAPTIVE_GIT_PROMOTE_MS = 100;
const ADAPTIVE_GIT_PROMOTE_ENTRIES = 2_000;

/**
 * Lightweight Git working-tree snapshot using a SINGLE `git --no-optional-locks status
 * --porcelain=v2 --branch -z --untracked-files=normal -- .` spawn (HEAD OID + dirty/untracked
 * paths in one pass), then `lstat`/racy content hashing only on reported dirty/untracked paths.
 * Returns null when `cwd` is not a Git worktree or Git fails/caps.
 */
export async function snapshotGitWorkspace(
  cwd: string,
  limits: WorkspaceSnapshotLimits = WORKSPACE_SNAPSHOT_LIMITS,
  racySinceMs?: number,
): Promise<Extract<WorkspaceSnapshot, { ok: true }> | null> {
  const startedAtMs = Date.now();
  const startedAt = performance.now();
  const anchorMs = racySinceMs !== undefined && Number.isFinite(racySinceMs) ? racySinceMs : startedAtMs;
  const racyThresholdNs = BigInt(Math.floor(anchorMs - limits.racyWindowMs)) * 1_000_000n;
  const remainingMs = (): number => Math.max(0, limits.maxMs - (performance.now() - startedAt));

  let cwdReal: string;
  try {
    const root = await fs.stat(cwd, { bigint: true });
    if (!root.isDirectory()) return null;
    cwdReal = realpathSync(cwd);
  } catch {
    return null;
  }

  let topReal = gitTopCache.get(cwdReal);
  // Invalidate cache if a nested `.git` was created directly inside `cwdReal`.
  if (topReal && topReal !== cwdReal) {
    try {
      await fs.lstat(path.join(cwdReal, ".git"));
      topReal = undefined;
      gitTopCache.delete(cwdReal);
    } catch { /* no nested .git */ }
  }
  if (!topReal) {
    const topRes = await runGit(cwdReal, ["rev-parse", "--show-toplevel"], remainingMs());
    if (!topRes || topRes.exitCode !== 0) return null;
    try { topReal = realpathSync(topRes.stdout.trim()); } catch { return null; }
    gitTopCache.set(cwdReal, topReal);
  }
  const relFromTop = path.relative(topReal, cwdReal);
  if (relFromTop === ".." || relFromTop.startsWith(`..${path.sep}`) || path.isAbsolute(relFromTop)) return null;

  const statusRes = await runGit(
    cwdReal,
    ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal", "--", "."],
    remainingMs(),
  );
  if (!statusRes || statusRes.exitCode !== 0 || remainingMs() <= 0) {
    // Stale cached toplevel (e.g. repo moved/removed) — clear once.
    gitTopCache.delete(cwdReal);
    return null;
  }

  let digest = 0n;
  let entries = 0;
  let degraded = 0;
  let racyBytes = 0;
  const paths = new Map<string, bigint>();
  const record = (entry: string, rel: string): void => {
    const hash = BigInt(Bun.hash.wyhash(entry));
    if (!paths.has(rel)) entries += 1;
    digest = (digest - (paths.get(rel) ?? 0n) + hash) & DIGEST_MASK;
    paths.set(rel, hash);
  };

  interface DirtyItem { xy: string; rel: string; abs: string }
  const items: DirtyItem[] = [];
  const raw = statusRes.stdout;
  let headSha = "UNBORN";
  let idx = 0;
  while (idx < raw.length) {
    const nul = raw.indexOf("\0", idx);
    if (nul === -1) break;
    const rec = raw.slice(idx, nul);
    idx = nul + 1;
    if (!rec) continue;
    if (rec.startsWith("# branch.oid ")) {
      const oid = rec.slice("# branch.oid ".length).trim();
      headSha = !oid || oid === "(initial)" ? "UNBORN" : oid;
      continue;
    }
    if (rec[0] === "#") continue;

    let xy = "";
    let repoRel = "";
    if (rec.startsWith("1 ")) {
      // `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>`
      const match = /^1 (\S+) \S+ \S+ \S+ \S+ \S+ \S+ ([\s\S]*)$/.exec(rec);
      if (!match) continue;
      xy = match[1]!;
      repoRel = match[2]!;
    } else if (rec.startsWith("2 ")) {
      // `2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>\0`
      const match = /^2 (\S+) \S+ \S+ \S+ \S+ \S+ \S+ \S+ ([\s\S]*)$/.exec(rec);
      const oldNul = raw.indexOf("\0", idx);
      if (oldNul !== -1) idx = oldNul + 1;
      if (!match) continue;
      xy = match[1]!;
      repoRel = match[2]!;
    } else if (rec.startsWith("u ")) {
      // `u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>`
      const match = /^u (\S+) \S+ \S+ \S+ \S+ \S+ \S+ \S+ \S+ ([\s\S]*)$/.exec(rec);
      if (!match) continue;
      xy = match[1]!;
      repoRel = match[2]!;
    } else if (rec.startsWith("? ")) {
      xy = "??";
      repoRel = rec.slice(2);
    } else {
      continue;
    }

    const abs = path.resolve(topReal, repoRel);
    const rel = path.relative(cwdReal, abs).split(path.sep).join("/");
    if (!rel || rel === ".." || rel.startsWith("../")) continue;
    if (isExcludedSnapshotPath(rel, repoRel.endsWith("/"))) continue;
    items.push({ xy, rel, abs });
    if (items.length > limits.maxEntries) return null;
  }

  record(`head:${headSha}`, ".git/HEAD");

  for (const item of items) {
    if (entries > limits.maxEntries || remainingMs() <= 0) return null;
    let stat: BigIntStats;
    try {
      stat = await fs.lstat(item.abs, { bigint: true });
    } catch (error) {
      if (vanished(error)) {
        record(`g:${item.rel}:${item.xy}:deleted`, item.rel);
        continue;
      }
      return null;
    }
    if (stat.isDirectory()) {
      if (isExcludedSnapshotPath(item.rel, true)) continue;
      if (item.xy === "??") {
        const itemHasDotSegment = item.rel.split("/").some(isDotDirSegment);
        const subSnap = await snapshotWorkspace(
          item.abs,
          {
            ...limits,
            maxEntries: Math.max(0, limits.maxEntries - entries),
            maxMs: remainingMs(),
          },
          anchorMs,
          itemHasDotSegment,
          item.rel,
        );
        if (!subSnap.ok) return null;
        if (subSnap.entries === 0) continue;
        // Skip untracked parent dirs that hold only excluded subdirs/files (e.g. `sub/.custom-daemon/locks/...`).
        const hasRealFile = subSnap.paths
          ? await (async () => {
              for (const subRel of subSnap.paths!.keys()) {
                try {
                  const st = await fs.lstat(path.join(item.abs, subRel));
                  if (!st.isDirectory()) return true;
                } catch { /* ignore */ }
              }
              return false;
            })()
          : true;
        if (!hasRealFile) continue;
        record(`d:${item.rel}`, item.rel);
        degraded += subSnap.degraded ?? 0;
        if (subSnap.paths) {
          for (const [subRel, subHash] of subSnap.paths) {
            if (entries > limits.maxEntries) return null;
            const fullRel = `${item.rel}/${subRel}`;
            record(`gsub:${fullRel}:${subHash}`, fullRel);
          }
        }
      } else {
        record(`g:${item.rel}:${item.xy}:dir:${stat.ino}`, item.rel);
      }
      continue;
    }
    if (!stat.isSymbolicLink() && isExcludedSnapshotPath(item.rel, false)) continue;
    const kind = stat.isSymbolicLink() ? "l" : stat.isFile() ? "f" : "o";
    let entry = `g:${kind}:${item.rel}:${item.xy}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`;
    if (kind === "l") {
      try { entry += `:t${await fs.readlink(item.abs)}`; }
      catch (error) {
        if (vanished(error)) {
          record(`g:${item.rel}:${item.xy}:deleted`, item.rel);
          continue;
        }
        return null;
      }
    } else if (kind === "f" && stat.mtimeNs >= racyThresholdNs) {
      const size = Number(stat.size);
      const canHash = size <= limits.racyMaxFileBytes && racyBytes + size <= limits.racyMaxTotalBytes;
      if (canHash) racyBytes += size;
      const hash = canHash ? await racyHashFile(item.abs, stat) : "unhashed";
      if (hash === "gone") {
        record(`g:${item.rel}:${item.xy}:deleted`, item.rel);
        continue;
      }
      if (hash === "unhashed") {
        degraded += 1;
        entry += ":x";
      } else {
        entry += `:h${hash}`;
      }
    }
    record(entry, item.rel);
  }

  return { ok: true, digest, entries, degraded, elapsedMs: performance.now() - startedAt, startedAtMs, paths, mode: "git" };
}

/** Clear adaptive Git snapshot caches (used by tests). */
export function resetWorkspaceSnapshotCaches(): void {
  gitTopCache.clear();
  promotedGitDirs.clear();
}

/**
 * Production default: adaptive Git fast-path promotion + single-spawn `porcelain=v2` fallback.
 * Mode-consistency invariant: only promotes to `git` mode when `since === undefined` (`before`
 * snapshot) or on `cap`, so `before` and `after` never compare incompatible walk vs git digests.
 */
export const defaultWorkspaceSnapshotter: WorkspaceSnapshotter = async (cwd, since) => {
  let cwdReal: string | undefined;
  try { cwdReal = realpathSync(cwd); } catch { /* leave undefined */ }

  // Apply promoted Git mode to BOTH `before` (since===undefined) AND `after` (since!==undefined)
  // so `before` and `after` never compare incompatible walk vs git digests!
  if (cwdReal && promotedGitDirs.has(cwdReal)) {
    const gitSnap = await snapshotGitWorkspace(cwd, WORKSPACE_SNAPSHOT_LIMITS, since);
    if (gitSnap) return gitSnap;
    if (since === undefined) promotedGitDirs.delete(cwdReal);
  }

  const snap = await snapshotWorkspace(cwd, WORKSPACE_SNAPSHOT_LIMITS, since);
  if (!snap.ok && snap.reason === "cap") {
    const gitSnap = await snapshotGitWorkspace(cwd, WORKSPACE_SNAPSHOT_LIMITS, since);
    if (gitSnap) {
      if (cwdReal && since === undefined) promotedGitDirs.add(cwdReal);
      return gitSnap;
    }
  }
  if (
    snap.ok &&
    since === undefined &&
    cwdReal &&
    (snap.elapsedMs > ADAPTIVE_GIT_PROMOTE_MS || snap.entries > ADAPTIVE_GIT_PROMOTE_ENTRIES)
  ) {
    const gitSnap = await snapshotGitWorkspace(cwd, WORKSPACE_SNAPSHOT_LIMITS, since);
    if (gitSnap) {
      promotedGitDirs.add(cwdReal);
      return gitSnap;
    }
  }
  return snap;
};
/** Pure: true when either side failed, or digest/entry count differ. */
export function workspaceSnapshotChanged(before: WorkspaceSnapshot, after: WorkspaceSnapshot): boolean {
  if (!before.ok || !after.ok) return true;
  return before.digest !== after.digest || before.entries !== after.entries;
}

/** Result of comparing two snapshots path by path (sorted, relative to the workspace root). */
export interface SnapshotPathChange {
  added: string[];
  removed: string[];
  modified: string[];
}

/**
 * Paths that differ between two successful snapshots. Null when either side cannot say (a failed
 * snapshot, or a hand-built one without a per-path map) — callers then fall back to the bare
 * digest verdict. Directories are reported by name too; their mtimes are not fingerprinted.
 */
export function snapshotChangedPaths(before: WorkspaceSnapshot, after: WorkspaceSnapshot): SnapshotPathChange | null {
  if (!before.ok || !after.ok || !before.paths || !after.paths) return null;
  const added: string[] = [];
  const modified: string[] = [];
  const removed: string[] = [];
  for (const [rel, hash] of after.paths) {
    const prev = before.paths.get(rel);
    if (prev === undefined) added.push(rel);
    else if (prev !== hash) modified.push(rel);
  }
  for (const rel of before.paths.keys()) if (!after.paths.has(rel)) removed.push(rel);
  return { added: added.sort(), removed: removed.sort(), modified: modified.sort() };
}

/** `modified a/b.json; added c.txt (+3 more)` — at most `limit` paths, for notices and gate messages. */
export function formatSnapshotChange(change: SnapshotPathChange, limit = 5): string {
  const items = [
    ...change.modified.map(p => `modified ${p}`),
    ...change.added.map(p => `added ${p}`),
    ...change.removed.map(p => `removed ${p}`),
  ];
  if (items.length === 0) return "no path-level difference";
  const shown = items.slice(0, limit).join("; ");
  return items.length > limit ? `${shown} (+${items.length - limit} more)` : shown;
}

const realOrResolved = (target: string): string => {
  try { return realpathSync(target); } catch { return path.resolve(target); }
};

function accountHomedir(): string {
  try { return os.userInfo().homedir; } catch { return os.homedir(); }
}

function defaultScratchRoots(cwd: string): string[] {
  // `os.homedir()` / `os.tmpdir()` follow $HOME / $TMPDIR, so the account's real home is listed too.
  return [os.homedir(), accountHomedir(), path.parse(path.resolve(cwd)).root, os.tmpdir(), "/tmp", "/var/tmp"];
}

/**
 * True when `cwd` IS a shared scratch root — `$HOME`, the filesystem root, or a system temp directory —
 * rather than a directory inside one. Those roots are written by unrelated processes (daemon heartbeats,
 * logs, other agents), are often too large or partly unreadable to snapshot, and hold no project whose
 * verifier could ever run, so a snapshot diff there cannot be attributed to one shell call. A project
 * directory nested under them (a `mkdtemp` dir, `~/work/app`) is NOT a scratch root and stays gated.
 */
export function isSharedScratchRoot(cwd: string, roots: readonly string[] = defaultScratchRoots(cwd)): boolean {
  const here = realOrResolved(cwd);
  return roots.some(root => realOrResolved(root) === here);
}
