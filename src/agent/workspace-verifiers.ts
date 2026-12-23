/**
 * Workspace-aware verification helpers for the completion gate.
 *
 * Kept separate from `loop-guards.ts` so `loop-guards.ts` remains 100% pure
 * (zero filesystem imports). Handles:
 *  - build/test runner manifest detection (ignoring `.git` and `.jeo`)
 *  - standalone script eligibility checks (preventing bypass of real repo suites)
 *  - workspace-aware verification command suggestions
 *  - external system temp scratch path detection (symlink-safe)
 */
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hasProjectMarker } from "./snapshot-target";
import { isSharedScratchRoot } from "./workspace-snapshot";

export type ProjectEcosystem =
  | "js"
  | "rust"
  | "go"
  | "python"
  | "dotnet"
  | "jvm"
  | "ruby"
  | "swift"
  | "dart"
  | "elixir"
  | "zig"
  | "make";

export interface WorkspaceManifestInfo {
  ecosystems: Set<ProjectEcosystem>;
  hasProjectRunner: boolean;
  commands: string[];
  /** Nearest ancestor-or-self directory containing a build/test manifest, or null. */
  rootDir: string | null;
}

export const STANDALONE_SCRIPT_EXTENSIONS: ReadonlySet<string> = new Set([
  ".ps1",
  ".sh",
  ".bash",
  ".zsh",
  ".ksh",
  ".bat",
  ".cmd",
  ".py",
  ".pyw",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".rb",
  ".pl",
  ".php",
]);

/** Pure data/report output extensions eligible to be ignored ONLY when newly created
 *  by a clean standalone script in a manifest-less workspace (never manifests/CI/HTML/XML). */
export const SCRIPT_DATA_OUTPUT_EXTENSIONS: ReadonlySet<string> = new Set([
  ".md",
  ".txt",
  ".csv",
  ".tsv",
  ".json",
  ".yaml",
  ".yml",
  ".log",
]);

const MANIFEST_OR_CONFIG_BASENAMES: ReadonlySet<string> = new Set([
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "jsconfig.json",
  "deno.json",
  "deno.jsonc",
  "composer.json",
  "pom.xml",
  "cargo.toml",
  "go.mod",
  "pyproject.toml",
  "pytest.ini",
  "setup.py",
  "setup.cfg",
  "tox.ini",
  "gemfile",
  "package.swift",
  "pubspec.yaml",
  "mix.exs",
  "build.zig",
  "makefile",
  "justfile",
  "dockerfile",
]);

const PROJECT_PROTECTED_DIRS: ReadonlySet<string> = new Set([
  "src",
  "lib",
  "app",
  "apps",
  "packages",
  "pkg",
  "internal",
  "cmd",
  "bin",
  "server",
  "client",
  "tools",
  "deploy",
  "ci",
  "infra",
  "test",
  "tests",
  "scripts",
  ".github",
]);

const MAX_MANIFEST_LEVELS = 12;
const MAX_SYMLINK_HOPS = 16;

/**
 * Resolve symlinks — including dangling symlinks — and missing trailing segments so
 * macOS `/tmp -> /private/tmp` and `/tmp/link -> <cwd>/new.ts` both resolve truthfully.
 */
export function realOrResolved(target: string, depth = 0): string {
  const resolved = path.resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    if (depth < MAX_SYMLINK_HOPS) {
      try {
        const st = lstatSync(resolved);
        if (st.isSymbolicLink()) {
          const linkTarget = readlinkSync(resolved);
          const next = path.isAbsolute(linkTarget)
            ? linkTarget
            : path.resolve(path.dirname(resolved), linkTarget);
          return realOrResolved(next, depth + 1);
        }
      } catch {
        // Not a symlink (or inaccessible); fall through to ancestor walk.
      }
    }
    const suffix: string[] = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      suffix.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(realpathSync(cur), ...suffix);
      } catch {
        // Keep climbing.
      }
    }
  }
}

function accountHomedir(): string {
  try { return os.userInfo().homedir; } catch { return os.homedir(); }
}

function defaultScratchRoots(cwd: string): string[] {
  return [
    os.homedir(),
    accountHomedir(),
    path.parse(path.resolve(cwd)).root,
    os.tmpdir(),
    "/tmp",
    "/var/tmp",
  ];
}

function isStrictlyInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function safeReaddir(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

function detectJsPm(dir: string): "bun" | "pnpm" | "yarn" | "npm" {
  if (existsSync(path.join(dir, "bun.lock")) || existsSync(path.join(dir, "bun.lockb"))) return "bun";
  if (existsSync(path.join(dir, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(path.join(dir, "yarn.lock"))) return "yarn";
  return "npm";
}

function pmScriptCmd(pm: "bun" | "pnpm" | "yarn" | "npm", script: string): string {
  if (script === "test") return pm === "yarn" ? "yarn test" : `${pm} test`;
  return pm === "yarn" ? `yarn ${script}` : `${pm} run ${script}`;
}

function pushUnique(out: string[], cmd: string): void {
  if (!out.includes(cmd)) out.push(cmd);
}

function normalizeRelForCheck(displayPath: string): string {
  return displayPath.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function isInProtectedProjectDir(displayPath: string): boolean {
  const norm = normalizeRelForCheck(displayPath).toLowerCase();
  const segments = norm.split("/").filter(Boolean);
  for (let i = 0; i < segments.length - 1; i++) {
    if (PROJECT_PROTECTED_DIRS.has(segments[i]!)) return true;
  }
  return false;
}

/** True for project manifests, CI configs, compose files, or paths inside protected dirs. */
export function isManifestOrConfigPath(relPath: string): boolean {
  const norm = normalizeRelForCheck(relPath).toLowerCase();
  const base = path.posix.basename(norm);
  if (MANIFEST_OR_CONFIG_BASENAMES.has(base)) return true;
  if (/^(?:docker-compose|compose)\.(?:ya?ml)$/.test(base)) return true;
  if (/\.(?:csproj|fsproj|sln)$/.test(base)) return true;
  if (isInProtectedProjectDir(norm)) return true;
  return false;
}

/**
 * Inspect `cwd` and up to 12 ancestor directories (stopping before any shared
 * scratch root) for actual build/test runner manifests.
 *
 * NOTE: `.git` and `.jeo` are intentionally NOT treated as build/test manifests.
 */
export function detectWorkspaceManifests(
  cwd: string,
  scratchRoots?: readonly string[],
): WorkspaceManifestInfo {
  const ecosystems = new Set<ProjectEcosystem>();
  const commands: string[] = [];
  const roots = scratchRoots ? [...scratchRoots] : defaultScratchRoots(cwd);
  let rootDir: string | null = null;

  let current = realOrResolved(cwd);
  for (let level = 0; level < MAX_MANIFEST_LEVELS; level++) {
    const parent = path.dirname(current);
    if (parent === current || isSharedScratchRoot(current, roots)) break;

    const entries = safeReaddir(current);
    const hasFile = (name: string) => entries.includes(name);
    let foundHere = false;

    // JS / TS / Deno
    const hasPkgJson = hasFile("package.json");
    const hasTsConfig = hasFile("tsconfig.json");
    const hasDenoJson = hasFile("deno.json") || hasFile("deno.jsonc");
    if (hasPkgJson || hasTsConfig || hasDenoJson) {
      ecosystems.add("js");
      foundHere = true;
      let addedTypecheck = false;
      if (hasPkgJson) {
        const pm = detectJsPm(current);
        try {
          const parsed = JSON.parse(readFileSync(path.join(current, "package.json"), "utf8")) as {
            scripts?: Record<string, unknown>;
          };
          const scripts = parsed?.scripts && typeof parsed.scripts === "object" && !Array.isArray(parsed.scripts)
            ? parsed.scripts
            : {};
          const testScript = typeof scripts.test === "string" ? scripts.test : "";
          if (testScript && !/Error:\s*no test specified/i.test(testScript)) {
            pushUnique(commands, pmScriptCmd(pm, "test"));
          }
          for (const key of ["typecheck", "type-check", "lint", "build"] as const) {
            if (typeof scripts[key] === "string" && scripts[key].trim().length > 0) {
              pushUnique(commands, pmScriptCmd(pm, key));
              if (key === "typecheck" || key === "type-check") addedTypecheck = true;
            }
          }
        } catch {
          // Malformed package.json still marks JS ecosystem without inventing scripts.
        }
      }
      if (hasTsConfig && !addedTypecheck) {
        pushUnique(commands, "tsc --noEmit");
      }
      if (hasDenoJson) {
        pushUnique(commands, "deno test");
        pushUnique(commands, "deno check");
      }
    }

    // Rust
    if (hasFile("Cargo.toml")) {
      ecosystems.add("rust");
      foundHere = true;
      pushUnique(commands, "cargo test");
      pushUnique(commands, "cargo check");
    }

    // Go
    if (hasFile("go.mod")) {
      ecosystems.add("go");
      foundHere = true;
      pushUnique(commands, "go test ./...");
      pushUnique(commands, "go vet ./...");
    }

    // Python
    if (
      hasFile("pyproject.toml") ||
      hasFile("pytest.ini") ||
      hasFile("setup.py") ||
      hasFile("setup.cfg") ||
      hasFile("tox.ini")
    ) {
      ecosystems.add("python");
      foundHere = true;
      pushUnique(commands, hasFile("uv.lock") ? "uv run pytest" : "pytest");
    }

    // .NET
    if (entries.some(e => /\.(?:csproj|fsproj|sln)$/i.test(e))) {
      ecosystems.add("dotnet");
      foundHere = true;
      pushUnique(commands, "dotnet test");
      pushUnique(commands, "dotnet build");
    }

    // JVM
    if (hasFile("pom.xml")) {
      ecosystems.add("jvm");
      foundHere = true;
      pushUnique(commands, "mvn test");
    }
    if (hasFile("build.gradle") || hasFile("build.gradle.kts")) {
      ecosystems.add("jvm");
      foundHere = true;
      pushUnique(commands, hasFile("gradlew") ? "./gradlew test" : "gradle test");
    }

    // Ruby
    if (hasFile("Gemfile")) {
      ecosystems.add("ruby");
      foundHere = true;
      pushUnique(commands, "bundle exec rspec");
    }

    // Swift
    if (hasFile("Package.swift")) {
      ecosystems.add("swift");
      foundHere = true;
      pushUnique(commands, "swift test");
    }

    // Dart / Flutter
    if (hasFile("pubspec.yaml")) {
      ecosystems.add("dart");
      foundHere = true;
      try {
        const pubspec = readFileSync(path.join(current, "pubspec.yaml"), "utf8");
        pushUnique(commands, /^\s*flutter\s*:/m.test(pubspec) ? "flutter test" : "dart test");
      } catch {
        pushUnique(commands, "dart test");
      }
    }

    // Elixir
    if (hasFile("mix.exs")) {
      ecosystems.add("elixir");
      foundHere = true;
      pushUnique(commands, "mix test");
    }

    // Zig
    if (hasFile("build.zig")) {
      ecosystems.add("zig");
      foundHere = true;
      pushUnique(commands, "zig build test");
    }

    // Make / Just
    if (hasFile("Makefile")) {
      ecosystems.add("make");
      foundHere = true;
      pushUnique(commands, "make test");
    }
    if (hasFile("Justfile") || hasFile("justfile")) {
      ecosystems.add("make");
      foundHere = true;
      pushUnique(commands, "just test");
    }

    if (foundHere && rootDir === null) rootDir = current;
    current = parent;
  }

  return {
    ecosystems,
    hasProjectRunner: ecosystems.size > 0,
    commands,
    rootDir,
  };
}

function scriptEcosystem(ext: string): ProjectEcosystem | null {
  switch (ext) {
    case ".ts":
    case ".tsx":
    case ".mts":
    case ".cts":
    case ".js":
    case ".jsx":
    case ".mjs":
    case ".cjs":
      return "js";
    case ".py":
    case ".pyw":
      return "python";
    case ".rb":
      return "ruby";
    default:
      return null;
  }
}

/**
 * Decide whether executing `displayPath` directly counts as valid verification
 * for that exact script file.
 */
export function isStandaloneScriptEligible(
  displayPath: string,
  ext: string,
  createdThisTurn: boolean,
  manifests: WorkspaceManifestInfo,
  extraPathToCheck?: string,
): boolean {
  const lowerExt = ext.toLowerCase();
  if (!STANDALONE_SCRIPT_EXTENSIONS.has(lowerExt)) return false;
  if (!manifests.hasProjectRunner) return true;
  const eco = scriptEcosystem(lowerExt);
  if (eco !== null && manifests.ecosystems.has(eco)) return false;
  if (!createdThisTurn) return false;
  if (isInProtectedProjectDir(displayPath)) return false;
  if (extraPathToCheck && isInProtectedProjectDir(extraPathToCheck)) return false;
  return true;
}

export type UnverifiedPathHint = string | { path: string; createdThisTurn?: boolean };

/**
 * Produce narrow, workspace-aware verification command suggestions.
 * Never suggests unrelated runners (e.g. `cargo test`, `go test ./...`) when
 * those manifests do not exist.
 */
export function suggestVerificationCommands(
  cwd: string,
  unverifiedPaths?: readonly UnverifiedPathHint[],
  scratchRoots?: readonly string[],
): string[] {
  const manifests = detectWorkspaceManifests(cwd, scratchRoots);
  const out: string[] = manifests.commands.slice(0, 5);

  const items = unverifiedPaths ?? [];
  for (const item of items) {
    if (out.length >= 5) break;
    const rawPath = typeof item === "string" ? item : item.path;
    const createdThisTurn = typeof item === "string" ? true : item.createdThisTurn === true;
    const norm = normalizeRelForCheck(rawPath);
    const ext = path.extname(norm).toLowerCase();
    const eligible = isStandaloneScriptEligible(norm, ext, createdThisTurn, manifests);
    if (!eligible && manifests.commands.length > 0) continue;
    if (!eligible) continue;

    const arg = /\s/.test(rawPath) ? `"${rawPath}"` : rawPath;
    if (ext === ".ps1") {
      if (out.length < 5) pushUnique(out, `powershell -NoProfile -ExecutionPolicy Bypass -File ${arg}`);
      if (out.length < 5) pushUnique(out, `pwsh -File ${arg}`);
    } else if (ext === ".py" || ext === ".pyw") {
      if (out.length < 5) pushUnique(out, `python3 ${arg}`);
      if (out.length < 5) pushUnique(out, `python3 -m py_compile ${arg}`);
    } else if (ext === ".sh" || ext === ".bash" || ext === ".zsh" || ext === ".ksh") {
      if (out.length < 5) pushUnique(out, `bash -n ${arg}`);
      if (out.length < 5) pushUnique(out, `bash ${arg}`);
    } else if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
      if (out.length < 5) pushUnique(out, `node ${arg}`);
      if (out.length < 5) pushUnique(out, `node --check ${arg}`);
    } else if (ext === ".ts" || ext === ".mts" || ext === ".cts") {
      if (out.length < 5) pushUnique(out, `bun ${arg}`);
    } else if (ext === ".bat" || ext === ".cmd") {
      if (out.length < 5) pushUnique(out, `cmd /c ${arg}`);
    } else if (ext === ".json" && !manifests.hasProjectRunner) {
      if (out.length < 5) pushUnique(out, `jq empty ${arg}`);
    }
  }

  return out.slice(0, 5);
}

/**
 * True only when `absPath` (resolving symlinks including dangling ones) is strictly
 * outside `cwd`, strictly inside a system temporary directory, and its parent chain
 * carries no project marker below temp roots (so editing a real repo placed inside
 * `/tmp/my-app` stays gated across all supported ecosystems).
 */
export function isExternalTempScratchPath(absPath: string, cwd: string): boolean {
  try {
    const targetReal = realOrResolved(absPath);
    const cwdReal = realOrResolved(cwd);
    if (targetReal === cwdReal || isStrictlyInside(cwdReal, targetReal)) return false;

    const rawTempRoots = [
      os.tmpdir(),
      "/tmp",
      "/var/tmp",
      process.env.TEMP,
      process.env.TMP,
    ].filter((r): r is string => typeof r === "string" && r.trim().length > 0);
    const tempRoots = rawTempRoots.map(r => realOrResolved(r));

    const insideTemp = tempRoots.some(root => isStrictlyInside(root, targetReal));
    if (!insideTemp) return false;

    const parentDir = path.dirname(targetReal);
    if (hasProjectMarker(parentDir, tempRoots)) return false;
    if (detectWorkspaceManifests(parentDir, tempRoots).hasProjectRunner) return false;
    return true;
  } catch {
    return false;
  }
}
