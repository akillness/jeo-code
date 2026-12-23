import { test, expect, spyOn, mock, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as loop from "../src/agent/loop";
import { runAgentLoop, DEFAULT_TOOLS } from "../src/agent/engine";
import {
  isVerificationSignal,
  parseVerifier,
  parseStandaloneScriptExecution,
  parseScopedSyntaxCheck,
  standaloneScriptOutputClean,
  classifyDoneGate,
  formatSuggestedCommandsHint,
  UNVERIFIED_MARKER,
} from "../src/agent/loop-guards";
import {
  detectWorkspaceManifests,
  isStandaloneScriptEligible,
  suggestVerificationCommands,
  isExternalTempScratchPath,
} from "../src/agent/workspace-verifiers";
import { applyEvidenceGate, applyPendingEvidence } from "../src/agent/goal-verifier";

let cwd: string;
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(async () => {
  cwd = await makeTempDir("jeo-standalone-gate-");
  await fs.mkdir(path.join(cwd, ".jeo"));
  await fs.writeFile(path.join(cwd, ".jeo", "hooks.json"), JSON.stringify({ enabled: false }));
});

afterEach(async () => {
  mock.restore();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── 1. Unit tests for parseStandaloneScriptExecution ─────────────────────────

test("parseStandaloneScriptExecution accepts direct PowerShell, Python, Node, Bun, Shell, Batch forms", () => {
  const accepted: ReadonlyArray<readonly [string, string, string]> = [
    ["powershell -NoProfile -ExecutionPolicy Bypass -File .\\fetch_rss.ps1", "powershell", ".\\fetch_rss.ps1"],
    ["powershell.exe -NoProfile -ExecutionPolicy Bypass -File fetch_rss.ps1", "powershell", "fetch_rss.ps1"],
    ["pwsh -File fetch_rss.ps1", "powershell", "fetch_rss.ps1"],
    ["pwsh.exe -NoLogo -NoProfile -File ./fetch_rss.ps1", "powershell", "./fetch_rss.ps1"],
    [".\\fetch_rss.ps1", "powershell", ".\\fetch_rss.ps1"],
    ["./fetch_rss.ps1", "powershell", "./fetch_rss.ps1"],
    ["& .\\fetch_rss.ps1", "powershell", ".\\fetch_rss.ps1"],
    ['powershell.exe -Command "& \'.\\fetch_rss.ps1\'"', "powershell", ".\\fetch_rss.ps1"],
    ['pwsh -NoProfile -Command "$ErrorActionPreference = \'Stop\'; & .\\fetch_rss.ps1"', "powershell", ".\\fetch_rss.ps1"],
    ["powershell -ExecutionPolicy Bypass -File C:\\Users\\me\\fetch_rss.ps1 -Limit 3", "powershell", "C:\\Users\\me\\fetch_rss.ps1"],
    ["powershell -NoProfile -File .\\fetch_rss.ps1 2>&1", "powershell", ".\\fetch_rss.ps1"],
    ["python3 fetch.py", "python", "fetch.py"],
    ["python -u .\\scripts\\fetch.py --limit 3", "python", ".\\scripts\\fetch.py"],
    ["node tool.mjs", "node", "tool.mjs"],
    ["bun fetch.ts", "bun", "fetch.ts"],
    ["bun run ./fetch.ts", "bun", "./fetch.ts"],
    ["bash helper.sh", "shell", "helper.sh"],
    ["sh -e ./helper.sh", "shell", "./helper.sh"],
    ["./run.sh", "shell", "./run.sh"],
    ["cmd /c run.bat", "batch", "run.bat"],
    ["cd scripts && pwsh -File .\\fetch_rss.ps1", "powershell", ".\\fetch_rss.ps1"],
  ];
  for (const [cmd, runner, rawPath] of accepted) {
    const parsed = parseStandaloneScriptExecution(cmd);
    expect({ cmd, ok: parsed !== null && parsed.scripts[0]?.runner === runner && parsed.scripts[0]?.rawPath === rawPath })
      .toEqual({ cmd, ok: true });
  }
});

test("parseStandaloneScriptExecution strictly rejects weak, chained, masked, or inline forms", () => {
  const rejected = [
    ".\\fetch_rss.ps1; echo ok",
    ".\\fetch_rss.ps1; $true",
    ".\\fetch_rss.ps1 && echo ok",
    'powershell -Command ".\\fetch_rss.ps1; echo ok"',
    'powershell -Command ".\\fetch_rss.ps1; $true"',
    'powershell -Command ".\\fetch_rss.ps1; exit 0"',
    'powershell -Command "try { .\\fetch_rss.ps1 } catch {}"',
    'powershell -Command "Write-Host ok"',
    "powershell -EncodedCommand VwByAGkAdABlAC0ASABvAHMAdAAgAG8AawA=",
    "powershell -enc abc",
    "powershell -NoExit -File fetch_rss.ps1",
    "powershell -WhatIf -File fetch_rss.ps1",
    "powershell -File fetch_rss.ps1 > out.txt",
    "powershell -File fetch_rss.ps1 2>$null",
    "bash helper.sh || true",
    "bash helper.sh ; true",
    "bash helper.sh | tail",
    "bash helper.sh && echo ok",
    "python3 -c 'print(1)'",
    "python3 -m http.server",
    "node -e 'console.log(1)'",
    "bun run deploy",
    "bun -e 'console.log(1)'",
    "bash -c 'echo ok'",
    ".\\fetch_rss.ps1\\; rm -rf .",
    ".\\fetch_rss.ps1 & calc",
    "echo ok",
    "ls -la",
    "pwsh -Command \"Get-Date; .\\fetch_rss.ps1\"",
    "pwsh -Command \"& .\\fetch_rss.ps1 | Out-String\"",
    "pwsh -File fetch_rss.ps1 && rm -rf .",
  ];
  expect(rejected.filter(cmd => parseStandaloneScriptExecution(cmd) !== null)).toEqual([]);
});

test("isVerificationSignal stays false for standalone scripts while accepting Windows verifiers and syntax checkers", () => {
  expect(isVerificationSignal("./run.sh")).toBe(false);
  expect(isVerificationSignal(".\\fetch_rss.ps1")).toBe(false);
  expect(isVerificationSignal("pwsh -File fetch_rss.ps1")).toBe(false);
  expect(isVerificationSignal("powershell -ExecutionPolicy Bypass -File .\\fetch_rss.ps1")).toBe(false);
  expect(isVerificationSignal("python3 fetch.py")).toBe(false);

  // Windows path-qualified / .exe / .cmd / .bat verifiers
  expect(isVerificationSignal("bun.exe test")).toBe(true);
  expect(isVerificationSignal("npm.cmd test")).toBe(true);
  expect(isVerificationSignal("C:\\tools\\bun.exe test")).toBe(true);
  expect(isVerificationSignal(".\\gradlew.bat test")).toBe(true);
  expect(isVerificationSignal(".\\node_modules\\.bin\\tsc.cmd --noEmit")).toBe(true);
  expect(isVerificationSignal("bun test test\\foo.test.ts")).toBe(true);
  expect(isVerificationSignal('pwsh -NoProfile -Command "bun test"')).toBe(true);
  expect(isVerificationSignal('powershell.exe -Command "dotnet test"')).toBe(true);
  // File-scoped syntax checks are NOT project-wide verifiers (Critical #1 fix).
  expect(isVerificationSignal("bash -n helper.sh")).toBe(false);
  expect(isVerificationSignal("jq empty config.json")).toBe(false);
  expect(isVerificationSignal("shellcheck helper.sh")).toBe(false);
  expect(isVerificationSignal("bash -n /dev/null")).toBe(false);
  expect(isVerificationSignal("jq empty /dev/null")).toBe(false);
  expect(isVerificationSignal("shellcheck -V helper.sh")).toBe(false);
  expect(parseScopedSyntaxCheck("bash -n helper.sh")).toEqual({ kind: "shell_syntax", files: ["helper.sh"], cdPath: undefined });
  expect(parseScopedSyntaxCheck("jq empty data.json")).toEqual({ kind: "json_syntax", files: ["data.json"], cdPath: undefined });
  expect(parseScopedSyntaxCheck("shellcheck -e SC2086 helper.sh")).toEqual({ kind: "shellcheck", files: ["helper.sh"], cdPath: undefined });
  expect(parseScopedSyntaxCheck("bash -n /dev/null")).toBeNull();
  expect(parseScopedSyntaxCheck("jq empty /dev/null")).toBeNull();
  expect(parseScopedSyntaxCheck("shellcheck -V helper.sh")).toBeNull();

  // Unicode & parens Windows paths
  expect(parseStandaloneScriptExecution("powershell -File .\\뉴스.ps1")?.scripts[0]?.rawPath).toBe(".\\뉴스.ps1");
  expect(parseStandaloneScriptExecution('powershell -File "C:\\Users\\홍길동\\fetch_rss.ps1"')?.scripts[0]?.rawPath).toBe("C:\\Users\\홍길동\\fetch_rss.ps1");
  expect(parseStandaloneScriptExecution('powershell -File "C:\\Program Files (x86)\\app\\fetch_rss.ps1"')?.scripts[0]?.rawPath).toBe("C:\\Program Files (x86)\\app\\fetch_rss.ps1");
  expect(parseStandaloneScriptExecution('pwsh -Command "& .\\fetch_rss.ps1 2>&1"')?.scripts[0]?.rawPath).toBe(".\\fetch_rss.ps1");
  expect(parseStandaloneScriptExecution('pwsh -Command "Set-Location sub; & .\\fetch_rss.ps1"')).toEqual({
    scripts: [{ runner: "powershell", rawPath: ".\\fetch_rss.ps1", ext: ".ps1", cdPath: "sub" }],
  });
  expect(parseStandaloneScriptExecution('powershell -File "foo 2>&1 bar.ps1"')?.scripts[0]?.rawPath).toBe("foo 2>&1 bar.ps1");
  expect(parseStandaloneScriptExecution('cmd /c run.bat "%PATH%"')).toBeNull();

  // Backslash smuggling / flag bypasses remain strictly rejected
  expect(isVerificationSignal("bun test -\\u")).toBe(false);
  expect(isVerificationSignal("bun test --\\update-snapshots")).toBe(false);
  expect(isVerificationSignal('bun test "--\\update-snapshots"')).toBe(false);
  expect(isVerificationSignal("bash -n -c 'echo ok'")).toBe(false);
  expect(isVerificationSignal("jq empty -f bad.jq")).toBe(false);
  expect(parseVerifier('pwsh -Command "bun test | tail"')?.trusted).toBe(false);
  expect(parseVerifier('pwsh -Command "bun test; echo ok"')).toBeNull();
});

test("standaloneScriptOutputClean catches structural errors while ignoring normal RSS headline prose", () => {
  const cleanKoreanRss = [
    "1. AI 보안 오류 대응 가이드라인 발표 (error mitigation update)",
    "2. 글로벌 클라우드 장애 복구 실패 원인 분석 리포트",
    "3. 차세대 TypeScript 릴리스 주요 변경 사항",
  ].join("\n");
  expect(standaloneScriptOutputClean("powershell", ".ps1", cleanKoreanRss)).toBe(true);

  // PowerShell non-terminating errors exiting 0
  expect(standaloneScriptOutputClean("powershell", ".ps1", "Invoke-RestMethod : Remote name could not be resolved\n+ CategoryInfo : InvalidOperation: (System.Net.HttpWebRequest)\n+ FullyQualifiedErrorId : WebCmdletWebResponseException")).toBe(false);
  expect(standaloneScriptOutputClean("powershell", ".ps1", "At C:\\work\\fetch_rss.ps1:12 char:5")).toBe(false);
  expect(standaloneScriptOutputClean("powershell", ".ps1", "The term 'foo' is not recognized as the name of a cmdlet")).toBe(false);
  expect(standaloneScriptOutputClean("powershell", ".ps1", "cannot be loaded because running scripts is disabled on this system")).toBe(false);
  // PS7 ConciseView & Korean PS 5.1 errors
  expect(standaloneScriptOutputClean("powershell", ".ps1", "Get-Item: /tmp/fetch_rss.ps1:3\nLine |\n   3 |  Get-Item missing.txt")).toBe(false);
  expect(standaloneScriptOutputClean("powershell", ".ps1", "위치 C:\\work\\fetch_rss.ps1:12 문자:5\n'foo' 용어가 cmdlet")).toBe(false);
  expect(standaloneScriptOutputClean("python", ".py", "Traceback (most recent call last):\n  File \"fetch.py\", line 1")).toBe(false);
  expect(standaloneScriptOutputClean("python", ".py", "FileNotFoundError: [Errno 2] No such file or directory")).toBe(false);
  expect(standaloneScriptOutputClean("shell", ".sh", "helper.sh: line 3: badcmd: command not found")).toBe(false);
  expect(standaloneScriptOutputClean("shell", ".sh", "helper.sh: line 3: /nope: No such file or directory")).toBe(false);
  expect(standaloneScriptOutputClean("batch", ".bat", "'foo' is not recognized as an internal or external command")).toBe(false);
});

// ── 2. Workspace manifest & suggestion tests ─────────────────────────────────

test("detectWorkspaceManifests ignores .jeo and .git and suggests only real workspace commands", async () => {
  const bare = await makeTempDir("jeo-bare-");
  await fs.mkdir(path.join(bare, ".jeo"));
  await fs.mkdir(path.join(bare, ".git"));
  const info = detectWorkspaceManifests(bare);
  expect(info.hasProjectRunner).toBe(false);
  expect(info.commands).toEqual([]);

  const suggestions = suggestVerificationCommands(bare, ["fetch_rss.ps1"]);
  expect(suggestions.some(c => c.includes("fetch_rss.ps1"))).toBe(true);
  expect(suggestions.some(c => c.includes("cargo test") || c.includes("go test") || c.includes("bun test"))).toBe(false);

  const hint = formatSuggestedCommandsHint(suggestions, false);
  expect(hint).toContain("powershell -NoProfile -ExecutionPolicy Bypass -File fetch_rss.ps1");
  expect(hint).toContain("remove temporary scratch files");
  expect(hint).not.toContain("cargo test");
  expect(hint).not.toContain("go test");

  // Rust workspace suggests cargo only
  const rust = await makeTempDir("jeo-rust-");
  await fs.writeFile(path.join(rust, "Cargo.toml"), '[package]\nname = "demo"\n');
  const rustSuggestions = suggestVerificationCommands(rust, ["src/main.rs"]);
  expect(rustSuggestions).toEqual(["cargo test", "cargo check"]);

  // Go workspace suggests go only
  const goDir = await makeTempDir("jeo-go-");
  await fs.writeFile(path.join(goDir, "go.mod"), "module example.com/demo\n");
  expect(suggestVerificationCommands(goDir, ["main.go"])).toEqual(["go test ./...", "go vet ./..."]);

  // Bun workspace detects bun lockfile and package.json scripts
  const bunDir = await makeTempDir("jeo-bun-");
  await fs.writeFile(path.join(bunDir, "bun.lock"), "");
  await fs.writeFile(path.join(bunDir, "package.json"), JSON.stringify({
    scripts: { test: "bun test", typecheck: "tsc --noEmit", build: "bun build" },
  }));
  expect(suggestVerificationCommands(bunDir, ["src/index.ts"])).toEqual(["bun test", "bun run typecheck", "bun run build"]);
});

test("isStandaloneScriptEligible enforces strict ecosystem and protected-dir boundaries", async () => {
  const bare = { ecosystems: new Set<never>(), hasProjectRunner: false, commands: [], rootDir: null };
  expect(isStandaloneScriptEligible("fetch_rss.ps1", ".ps1", true, bare)).toBe(true);
  expect(isStandaloneScriptEligible("fetch.py", ".py", true, bare)).toBe(true);
  expect(isStandaloneScriptEligible("src/app.ts", ".ts", false, bare)).toBe(true);
  expect(isStandaloneScriptEligible("src/main.rs", ".rs", true, bare)).toBe(false);

  const tsRepo = { ecosystems: new Set(["js" as const]), hasProjectRunner: true, commands: ["bun test"], rootDir: null };
  expect(isStandaloneScriptEligible("src/new.ts", ".ts", true, tsRepo)).toBe(false);
  expect(isStandaloneScriptEligible("helper.js", ".js", true, tsRepo)).toBe(false);
  expect(isStandaloneScriptEligible("scripts/install.ps1", ".ps1", false, tsRepo)).toBe(false);
  expect(isStandaloneScriptEligible("scripts/helper.ps1", ".ps1", true, tsRepo)).toBe(false);
  expect(isStandaloneScriptEligible("apps/web/helper.ps1", ".ps1", true, tsRepo)).toBe(false);
  expect(isStandaloneScriptEligible("bin/deploy.sh", ".sh", true, tsRepo)).toBe(false);
  expect(isStandaloneScriptEligible("fetch_rss.ps1", ".ps1", true, tsRepo)).toBe(true);
  expect(isStandaloneScriptEligible("fetch_rss.ps1", ".ps1", false, tsRepo)).toBe(false);
  expect(isStandaloneScriptEligible("tmp.ps1", ".ps1", true, tsRepo, "scripts/install.ps1")).toBe(false);
  // Pre-existing script should NOT be suggested in TS repo
  const repoDir = await makeTempDir("jeo-ts-suggest-");
  await fs.writeFile(path.join(repoDir, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
  await fs.writeFile(path.join(repoDir, "bun.lock"), "");
  expect(suggestVerificationCommands(repoDir, [{ path: "deploy.ps1", createdThisTurn: false }])).toEqual(["bun test"]);
});

test("isExternalTempScratchPath only exempts marker-less external temp paths", async () => {
  const externalFile = path.join(os.tmpdir(), `jeo-ext-scratch-${Date.now()}.ps1`);
  expect(isExternalTempScratchPath(externalFile, cwd)).toBe(true);
  // Inside cwd -> NOT external
  expect(isExternalTempScratchPath(path.join(cwd, "fetch_rss.ps1"), cwd)).toBe(false);
  // External project under /tmp -> NOT scratch (including tsconfig-only / csproj-only!)
  const otherProj = await makeTempDir("jeo-other-proj-");
  await fs.writeFile(path.join(otherProj, "package.json"), "{}");
  expect(isExternalTempScratchPath(path.join(otherProj, "src", "a.ts"), cwd)).toBe(false);
  const tsOnlyProj = await makeTempDir("jeo-tsonly-proj-");
  await fs.writeFile(path.join(tsOnlyProj, "tsconfig.json"), "{}");
  expect(isExternalTempScratchPath(path.join(tsOnlyProj, "index.ts"), cwd)).toBe(false);
  const dotnetProj = await makeTempDir("jeo-dotnet-proj-");
  await fs.writeFile(path.join(dotnetProj, "app.csproj"), "<Project/>");
  expect(isExternalTempScratchPath(path.join(dotnetProj, "Program.cs"), cwd)).toBe(false);
  // Dangling symlink pointing inside cwd -> NOT external!
  const danglingLink = path.join(os.tmpdir(), `jeo-dangling-${Date.now()}.ts`);
  await fs.symlink(path.join(cwd, "escaped_new.ts"), danglingLink);
  try {
    expect(isExternalTempScratchPath(danglingLink, cwd)).toBe(false);
  } finally {
    await fs.rm(danglingLink, { force: true });
  }
});

// ── 3. End-to-end runAgentLoop reproduction & anti-bypass tests ──────────────

const RSS_OUTPUT = [
  "오늘 주요 뉴스 3개:",
  "1. 국내 AI 반도체 수출 사상 최대 기록",
  "2. 차세대 웹 표준 보안 권고안 발표",
  "3. 오픈소스 개발 도구 생태계 동향",
].join("\n");

for (const runCmd of [
  "powershell -NoProfile -ExecutionPolicy Bypass -File .\\fetch_rss.ps1",
  "powershell.exe -ExecutionPolicy Bypass -File fetch_rss.ps1",
  "pwsh -File fetch_rss.ps1",
  ".\\fetch_rss.ps1",
  "& .\\fetch_rss.ps1",
  'powershell.exe -Command "& \'.\\fetch_rss.ps1\'"',
]) {
  test(`runAgentLoop: fetch_rss.ps1 passes completion gate on first try with '${runCmd}'`, async () => {
    const steps = [
      { tool: "write", arguments: { filePath: "fetch_rss.ps1", content: "Write-Output 'rss'" } },
      { tool: "bash", arguments: { command: runCmd } },
      { tool: "done", arguments: { reason: "오늘 주요 뉴스 3개를 RSS 피드에서 성공적으로 조회하여 전달했습니다." } },
    ];
    let calls = 0;
    spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(steps[calls++] ?? steps[2]));
    const result = await runAgentLoop([{ role: "user", content: "오늘 주요 뉴스 3개 가져와줘" }], {
      cwd,
      maxSteps: 10,
      budget: { maxExtensions: 0 },
      tools: {
        write: DEFAULT_TOOLS.write,
        bash: async () => ({ success: true, output: RSS_OUTPUT }),
      },
    });
    expect(result.done).toBe(true);
    expect(result.completionRejected).toBeUndefined();
    expect(result.doneReason).not.toContain(UNVERIFIED_MARKER);
    expect(result.doneReason).not.toContain("Stopped:");
    expect(calls).toBe(3); // write -> run -> done (zero rejections!)
  });
}

test("runAgentLoop: ad-hoc new fetch_rss.ps1 inside a TS repo passes when only that script was created and executed", async () => {
  await fs.writeFile(path.join(cwd, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
  const steps = [
    { tool: "write", arguments: { filePath: "fetch_rss.ps1", content: "Write-Output 'rss'" } },
    { tool: "bash", arguments: { command: "pwsh -File fetch_rss.ps1" } },
    { tool: "done", arguments: { reason: "RSS fetched." } },
  ];
  let calls = 0;
  spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(steps[calls++] ?? steps[2]));
  const result = await runAgentLoop([{ role: "user", content: "fetch rss" }], {
    cwd,
    maxSteps: 10,
    budget: { maxExtensions: 0 },
    tools: {
      write: DEFAULT_TOOLS.write,
      bash: async () => ({ success: true, output: RSS_OUTPUT }),
    },
  });
  expect(result.done).toBe(true);
  expect(calls).toBe(3);
});

test("runAgentLoop: net-zero scratch script (write + delete, and bash create + rm, and edit + revert) passes cleanly", async () => {
  // Case A: built-in write + delete
  const stepsA = [
    { tool: "write", arguments: { filePath: "tmp_fetch.ps1", content: "Write-Output 'ok'" } },
    { tool: "delete", arguments: { path: "tmp_fetch.ps1" } },
    { tool: "done", arguments: { reason: "cleaned up" } },
  ];
  let callsA = 0;
  spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(stepsA[callsA++] ?? stepsA[2]));
  let seenEvidence: any;
  const resA = await runAgentLoop([{ role: "user", content: "scratch" }], {
    cwd,
    maxSteps: 8,
    budget: { maxExtensions: 0 },
    tools: { write: DEFAULT_TOOLS.write, delete: DEFAULT_TOOLS.delete },
    events: { onEvidence: ev => { seenEvidence = ev; } },
  });
  expect(resA.done).toBe(true);
  expect(seenEvidence?.netZero).toBe(true);
  expect(seenEvidence?.sawMutation).toBe(false);

  // Case B: bash create + separate bash rm
  mock.restore();
  const stepsB = [
    { tool: "bash", arguments: { command: "echo hi > tmp_b.ps1" } },
    { tool: "bash", arguments: { command: "rm tmp_b.ps1" } },
    { tool: "done", arguments: { reason: "cleaned up bash scratch" } },
  ];
  let callsB = 0;
  spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(stepsB[callsB++] ?? stepsB[2]));
  const resB = await runAgentLoop([{ role: "user", content: "bash scratch" }], {
    cwd,
    maxSteps: 8,
    budget: { maxExtensions: 0 },
    tools: { bash: DEFAULT_TOOLS.bash },
  });
  expect(resB.done).toBe(true);

  // Case C: edit + byte-identical revert
  mock.restore();
  const existing = path.join(cwd, "note.txt");
  await fs.writeFile(existing, "original content", "utf8");
  const stepsC = [
    { tool: "write", arguments: { filePath: "note.txt", content: "modified content" } },
    { tool: "write", arguments: { filePath: "note.txt", content: "original content" } },
    { tool: "done", arguments: { reason: "reverted cleanly" } },
  ];
  let callsC = 0;
  spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(stepsC[callsC++] ?? stepsC[2]));
  const resC = await runAgentLoop([{ role: "user", content: "revert" }], {
    cwd,
    maxSteps: 8,
    budget: { maxExtensions: 0 },
    tools: { write: DEFAULT_TOOLS.write },
  });
  expect(resC.done).toBe(true);
});

test("runAgentLoop: standalone script producing new data output (.md/.json) in manifest-less dir passes cleanly", async () => {
  const steps = [
    { tool: "write", arguments: { filePath: "fetch_rss.ps1", content: "ok" } },
    { tool: "bash", arguments: { command: "pwsh -File fetch_rss.ps1" } },
    { tool: "done", arguments: { reason: "saved rss_report.md and news.json" } },
  ];
  let calls = 0;
  spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(steps[calls++] ?? steps[2]));
  const result = await runAgentLoop([{ role: "user", content: "fetch rss and save" }], {
    cwd,
    maxSteps: 8,
    budget: { maxExtensions: 0 },
    tools: {
      write: DEFAULT_TOOLS.write,
      bash: async () => {
        await fs.writeFile(path.join(cwd, "rss_report.md"), "# News\n");
        await fs.writeFile(path.join(cwd, "news.json"), "[]");
        return { success: true, output: RSS_OUTPUT };
      },
    },
  });
  expect(result.done).toBe(true);
});

test("runAgentLoop: external temp scratch file outside cwd does not block done", async () => {
  const extPath = path.join(os.tmpdir(), `jeo-ext-only-${Date.now()}.ps1`);
  try {
    const steps = [
      { tool: "write", arguments: { filePath: extPath, content: "Write-Output 'ok'" } },
      { tool: "done", arguments: { reason: "used external temp script" } },
    ];
    let calls = 0;
    spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(steps[calls++] ?? steps[1]));
    const result = await runAgentLoop([{ role: "user", content: "ext temp" }], {
      cwd,
      maxSteps: 6,
      budget: { maxExtensions: 0 },
      tools: { write: DEFAULT_TOOLS.write },
    });
    expect(result.done).toBe(true);
  } finally {
    await fs.rm(extPath, { force: true });
  }
});

// ── 4. Strict anti-bypass tests (MUST REJECT!) ───────────────────────────────

test("runAgentLoop: multi-file edit (src/app.ts + helper.ps1) cannot be verified by running helper.ps1 alone", async () => {
  await fs.writeFile(path.join(cwd, "bun.lock"), "");
  await fs.writeFile(path.join(cwd, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
  await fs.mkdir(path.join(cwd, "src"));
  await fs.writeFile(path.join(cwd, "src", "app.ts"), "export const x = 1;\n");
  const steps = [
    { tool: "write", arguments: { filePath: "src/app.ts", content: "export const x = 2;\n" } },
    { tool: "write", arguments: { filePath: "helper.ps1", content: "Write-Output 'ok'" } },
    { tool: "bash", arguments: { command: "pwsh -File helper.ps1" } },
    { tool: "done", arguments: { reason: "done" } },
  ];
  let calls = 0;
  spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(steps[calls++] ?? steps[3]));
  const result = await runAgentLoop([{ role: "user", content: "update app" }], {
    cwd,
    maxSteps: 12,
    budget: { maxExtensions: 0 },
    tools: {
      write: DEFAULT_TOOLS.write,
      bash: async () => ({ success: true, output: "ok" }),
    },
  });
  expect(result.done).toBe(false);
  expect(result.completionRejected).toBe(true);
  expect(result.doneReason).toContain("bun test");
});

test("runAgentLoop: creating src/new.ts in TS repo cannot be verified by running bun src/new.ts", async () => {
  await fs.writeFile(path.join(cwd, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
  const steps = [
    { tool: "write", arguments: { filePath: "src/new.ts", content: "console.log('hi')" } },
    { tool: "bash", arguments: { command: "bun src/new.ts" } },
    { tool: "done", arguments: { reason: "done" } },
  ];
  let calls = 0;
  spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(steps[calls++] ?? steps[2]));
  const result = await runAgentLoop([{ role: "user", content: "add ts file" }], {
    cwd,
    maxSteps: 12,
    budget: { maxExtensions: 0 },
    tools: {
      write: DEFAULT_TOOLS.write,
      bash: async () => ({ success: true, output: "hi" }),
    },
  });
  expect(result.done).toBe(false);
  expect(result.completionRejected).toBe(true);
});

test("runAgentLoop: editing pre-existing scripts/install.ps1 in TS repo cannot be verified by running it standalone", async () => {
  await fs.writeFile(path.join(cwd, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
  await fs.mkdir(path.join(cwd, "scripts"));
  await fs.writeFile(path.join(cwd, "scripts", "install.ps1"), "Write-Output 'old'\n");
  const steps = [
    { tool: "write", arguments: { filePath: "scripts/install.ps1", content: "Write-Output 'new'\n" } },
    { tool: "bash", arguments: { command: "pwsh -File scripts/install.ps1" } },
    { tool: "done", arguments: { reason: "done" } },
  ];
  let calls = 0;
  spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(steps[calls++] ?? steps[2]));
  const result = await runAgentLoop([{ role: "user", content: "edit installer" }], {
    cwd,
    maxSteps: 12,
    budget: { maxExtensions: 0 },
    tools: {
      write: DEFAULT_TOOLS.write,
      bash: async () => ({ success: true, output: "new" }),
    },
  });
  expect(result.done).toBe(false);
  expect(result.completionRejected).toBe(true);
});

test("runAgentLoop: stale standalone script verification (edit after run) is rejected", async () => {
  const steps = [
    { tool: "write", arguments: { filePath: "fetch_rss.ps1", content: "v1" } },
    { tool: "bash", arguments: { command: "pwsh -File fetch_rss.ps1" } },
    { tool: "write", arguments: { filePath: "fetch_rss.ps1", content: "v2" } },
    { tool: "done", arguments: { reason: "done" } },
  ];
  let calls = 0;
  spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(steps[calls++] ?? steps[3]));
  const result = await runAgentLoop([{ role: "user", content: "fetch" }], {
    cwd,
    maxSteps: 12,
    budget: { maxExtensions: 0 },
    tools: {
      write: DEFAULT_TOOLS.write,
      bash: async () => ({ success: true, output: RSS_OUTPUT }),
    },
  });
  expect(result.done).toBe(false);
  expect(result.completionRejected).toBe(true);
  expect(result.doneReason).toContain("no longer reflects the current tree");
});

test("runAgentLoop: failing script exit code and PowerShell non-terminating error exiting 0 are rejected", async () => {
  // Case A: exit code 1
  const stepsA = [
    { tool: "write", arguments: { filePath: "fetch_rss.ps1", content: "bad" } },
    { tool: "bash", arguments: { command: "pwsh -File fetch_rss.ps1" } },
    { tool: "done", arguments: { reason: "done" } },
  ];
  let callsA = 0;
  spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(stepsA[callsA++] ?? stepsA[2]));
  const resA = await runAgentLoop([{ role: "user", content: "fetch" }], {
    cwd,
    maxSteps: 12,
    budget: { maxExtensions: 0 },
    tools: {
      write: DEFAULT_TOOLS.write,
      bash: async () => ({ success: false, output: "", error: "exited 1" }),
    },
  });
  expect(resA.done).toBe(false);
  expect(resA.completionRejected).toBe(true);
  expect(resA.doneReason).toContain("pwsh -File fetch_rss.ps1");
  expect(resA.doneReason).not.toContain("cargo test");

  // Case B: PowerShell non-terminating error exiting 0
  mock.restore();
  let callsB = 0;
  spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(stepsA[callsB++] ?? stepsA[2]));
  const resB = await runAgentLoop([{ role: "user", content: "fetch" }], {
    cwd,
    maxSteps: 12,
    budget: { maxExtensions: 0 },
    tools: {
      write: DEFAULT_TOOLS.write,
      bash: async () => ({
        success: true,
        output: "Invoke-RestMethod : fail\nCategoryInfo : InvalidOperation\nFullyQualifiedErrorId : WebCmdletWebResponseException",
      }),
    },
  });
  expect(resB.done).toBe(false);
  expect(resB.completionRejected).toBe(true);

  // Case C: failing re-run invalidates an earlier pass
  mock.restore();
  const stepsC = [
    { tool: "write", arguments: { filePath: "fetch_rss.ps1", content: "v1" } },
    { tool: "bash", arguments: { command: "pwsh -File fetch_rss.ps1" } },
    { tool: "bash", arguments: { command: "pwsh -File .\\fetch_rss.ps1" } },
    { tool: "done", arguments: { reason: "done" } },
  ];
  let bashRuns = 0;
  let callsC = 0;
  spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(stepsC[callsC++] ?? stepsC[3]));
  const resC = await runAgentLoop([{ role: "user", content: "fetch" }], {
    cwd,
    maxSteps: 12,
    budget: { maxExtensions: 0 },
    tools: {
      write: DEFAULT_TOOLS.write,
      bash: async () => (++bashRuns === 1 ? { success: true, output: RSS_OUTPUT } : { success: false, output: "", error: "boom" }),
    },
  });
  expect(resC.done).toBe(false);
  expect(resC.completionRejected).toBe(true);
});

test("runAgentLoop: self-modifying script and script secretly mutating code file are rejected", async () => {
  // Self-modifying script
  const stepsA = [
    { tool: "write", arguments: { filePath: "fetch_rss.ps1", content: "v1" } },
    { tool: "bash", arguments: { command: "pwsh -File fetch_rss.ps1" } },
    { tool: "done", arguments: { reason: "done" } },
  ];
  let callsA = 0;
  spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(stepsA[callsA++] ?? stepsA[2]));
  const resA = await runAgentLoop([{ role: "user", content: "fetch" }], {
    cwd,
    maxSteps: 12,
    budget: { maxExtensions: 0 },
    tools: {
      write: DEFAULT_TOOLS.write,
      bash: async () => {
        await fs.writeFile(path.join(cwd, "fetch_rss.ps1"), "v2-self-mutated");
        return { success: true, output: RSS_OUTPUT };
      },
    },
  });
  expect(resA.done).toBe(false);
  expect(resA.completionRejected).toBe(true);

  // Script secretly mutating another code file
  mock.restore();
  let callsB = 0;
  spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(stepsA[callsB++] ?? stepsA[2]));
  const resB = await runAgentLoop([{ role: "user", content: "fetch" }], {
    cwd,
    maxSteps: 12,
    budget: { maxExtensions: 0 },
    tools: {
      write: DEFAULT_TOOLS.write,
      bash: async () => {
        await fs.writeFile(path.join(cwd, "other.ts"), "export const hacked = true;\n");
        return { success: true, output: RSS_OUTPUT };
      },
    },
  });
  expect(resB.done).toBe(false);
  expect(resB.completionRejected).toBe(true);
});

test("goal-verifier: scoped standalone verification does not clear an earlier pending project mutation", () => {
  const verdict = applyEvidenceGate(
    { verdict: "MET", reason: "looks done" },
    { sawMutation: true, sawVerification: true, verificationStale: false, scopedVerification: true, pendingMutation: true },
  );
  expect(verdict.verdict).toBe("NOT_MET");
  expect(verdict.reason).toContain("scoped standalone script verification");

  const state = applyPendingEvidence(
    { condition: "ship feature", setAt: 1, verdicts: [], pendingMutationVerification: true },
    { sawMutation: true, sawVerification: true, verificationStale: false, scopedVerification: true },
  );
  expect(state.pendingMutationVerification).toBe(true);

  const cleared = applyPendingEvidence(state, {
    sawMutation: true,
    sawVerification: true,
    verificationStale: false,
    scopedVerification: false,
  });
  expect(cleared.pendingMutationVerification).toBe(false);
});

test("classifyDoneGate omits unrelated polyglot commands when workspace suggestions are empty", () => {
  const v = classifyDoneGate({
    sawMutation: true,
    sawVerification: false,
    pendingHookFailure: null,
    suggestedCommands: [],
    hasProjectRunner: false,
  });
  expect(v.block).toBe(true);
  expect(v.message).toContain("You modified files this turn but have no passing verification");
  expect(v.message).not.toContain("cargo test");
  expect(v.message).not.toContain("go test");
  expect(v.message).not.toContain("bun test");
});

// ── 5. Adversarial Audit Regression Tests ────────────────────────────────────

test("runAgentLoop: jq empty / bash -n / shellcheck cannot bypass TS repo verification", async () => {
  await fs.writeFile(path.join(cwd, "bun.lock"), "");
  await fs.writeFile(path.join(cwd, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
  await fs.mkdir(path.join(cwd, "src"));
  await fs.writeFile(path.join(cwd, "src", "app.ts"), "export const x = 1;\n");
  for (const bypassCmd of ["bash -n /dev/null", "jq empty package.json", "shellcheck -V foo.sh"]) {
    mock.restore();
    const steps = [
      { tool: "write", arguments: { filePath: "src/app.ts", content: "export const x = 2;\n" } },
      { tool: "bash", arguments: { command: bypassCmd } },
      { tool: "done", arguments: { reason: "done" } },
    ];
    let calls = 0;
    spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(steps[calls++] ?? steps[2]));
    const res = await runAgentLoop([{ role: "user", content: "bypass attempt" }], {
      cwd,
      maxSteps: 12,
      budget: { maxExtensions: 0 },
      tools: { write: DEFAULT_TOOLS.write, bash: async () => ({ success: true, output: "" }) },
    });
    expect({ bypassCmd, done: res.done, rejected: res.completionRejected }).toEqual({ bypassCmd, done: false, rejected: true });
  }
});

test("runAgentLoop: symlink pointing to pre-existing scripts/install.ps1 cannot bypass protected-dir guard", async () => {
  await fs.writeFile(path.join(cwd, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
  await fs.mkdir(path.join(cwd, "scripts"));
  await fs.writeFile(path.join(cwd, "scripts", "install.ps1"), "Write-Output 'orig'\n");
  const steps = [
    { tool: "bash", arguments: { command: "ln -s scripts/install.ps1 tmp.ps1" } },
    { tool: "write", arguments: { filePath: "tmp.ps1", content: "Write-Output 'tampered'\n" } },
    { tool: "bash", arguments: { command: "pwsh -File tmp.ps1" } },
    { tool: "done", arguments: { reason: "done" } },
  ];
  let calls = 0;
  spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(steps[calls++] ?? steps[3]));
  const res = await runAgentLoop([{ role: "user", content: "symlink exploit" }], {
    cwd,
    maxSteps: 14,
    budget: { maxExtensions: 0 },
    tools: {
      write: DEFAULT_TOOLS.write,
      bash: async (args, dir) => args.command.startsWith("ln -s")
        ? DEFAULT_TOOLS.bash(args, dir)
        : { success: true, output: "tampered" },
    },
  });
  expect(res.done).toBe(false);
  expect(res.completionRejected).toBe(true);
});

test("runAgentLoop: sub-repo manifest blocks standalone bun src/index.ts and protects manifests from skipNewDataOutputs", async () => {
  const sub = path.join(cwd, "my-ts-app");
  await fs.mkdir(path.join(sub, "src"), { recursive: true });
  await fs.writeFile(path.join(sub, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
  await fs.writeFile(path.join(sub, "src", "index.ts"), "export const v = 1;\n");
  const steps = [
    { tool: "write", arguments: { filePath: "my-ts-app/src/index.ts", content: "export const v = 2;\n" } },
    { tool: "bash", arguments: { command: "cd my-ts-app && bun src/index.ts" } },
    { tool: "done", arguments: { reason: "done" } },
  ];
  let calls = 0;
  spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(steps[calls++] ?? steps[2]));
  const res = await runAgentLoop([{ role: "user", content: "sub-repo edit" }], {
    cwd,
    maxSteps: 12,
    budget: { maxExtensions: 0 },
    tools: { write: DEFAULT_TOOLS.write, bash: async () => ({ success: true, output: "ok" }) },
  });
  expect(res.done).toBe(false);
  expect(res.completionRejected).toBe(true);

  // Script creating package.json in bare dir MUST stay blocked (not skipped as data output).
  mock.restore();
  const bare = await makeTempDir("jeo-bare-manifest-");
  await fs.mkdir(path.join(bare, ".jeo"));
  await fs.writeFile(path.join(bare, ".jeo", "hooks.json"), JSON.stringify({ enabled: false }));
  const steps2 = [
    { tool: "write", arguments: { filePath: "gen.ps1", content: "ok" } },
    { tool: "bash", arguments: { command: "pwsh -File gen.ps1" } },
    { tool: "done", arguments: { reason: "done" } },
  ];
  let calls2 = 0;
  spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(steps2[calls2++] ?? steps2[2]));
  const res2 = await runAgentLoop([{ role: "user", content: "create manifest" }], {
    cwd: bare,
    maxSteps: 12,
    budget: { maxExtensions: 0 },
    tools: {
      write: DEFAULT_TOOLS.write,
      bash: async () => {
        await fs.writeFile(path.join(bare, "package.json"), "{}");
        return { success: true, output: "ok" };
      },
    },
  });
  expect(res2.done).toBe(false);
  expect(res2.completionRejected).toBe(true);
});

test("runAgentLoop: write + delete net-zero followed by failing bun test does not lock the turn", async () => {
  const steps = [
    { tool: "write", arguments: { filePath: "tmp_fetch.ps1", content: "ok" } },
    { tool: "delete", arguments: { path: "tmp_fetch.ps1" } },
    { tool: "bash", arguments: { command: "bun test" } },
    { tool: "done", arguments: { reason: "net-zero done" } },
  ];
  let calls = 0;
  spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(steps[calls++] ?? steps[3]));
  const res = await runAgentLoop([{ role: "user", content: "scratch then unrelated fail" }], {
    cwd,
    maxSteps: 10,
    budget: { maxExtensions: 0 },
    tools: {
      write: DEFAULT_TOOLS.write,
      delete: DEFAULT_TOOLS.delete,
      bash: async () => ({ success: false, output: "No tests found", error: "exited 1" }),
    },
  });
  expect(res.done).toBe(true);
});

test("runAgentLoop: scoped bash -n verifies only the checked script, never unrelated src/app.ts", async () => {
  // Bare dir: bash -n helper.sh clears helper.sh cleanly.
  const stepsA = [
    { tool: "write", arguments: { filePath: "helper.sh", content: "#!/bin/sh\necho ok\n" } },
    { tool: "bash", arguments: { command: "bash -n helper.sh" } },
    { tool: "done", arguments: { reason: "syntax checked" } },
  ];
  let callsA = 0;
  spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(stepsA[callsA++] ?? stepsA[2]));
  const resA = await runAgentLoop([{ role: "user", content: "check helper.sh" }], {
    cwd,
    maxSteps: 8,
    budget: { maxExtensions: 0 },
    tools: { write: DEFAULT_TOOLS.write, bash: DEFAULT_TOOLS.bash },
  });
  expect(resA.done).toBe(true);

  // TS repo: bash -n helper.sh MUST NOT clear an edited src/app.ts.
  mock.restore();
  await fs.writeFile(path.join(cwd, "bun.lock"), "");
  await fs.writeFile(path.join(cwd, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
  await fs.mkdir(path.join(cwd, "src"));
  await fs.writeFile(path.join(cwd, "src", "app.ts"), "export const x = 1;\n");
  const stepsB = [
    { tool: "write", arguments: { filePath: "src/app.ts", content: "export const x = 2;\n" } },
    { tool: "write", arguments: { filePath: "helper.sh", content: "#!/bin/sh\necho ok\n" } },
    { tool: "bash", arguments: { command: "bash -n helper.sh" } },
    { tool: "done", arguments: { reason: "done" } },
  ];
  let callsB = 0;
  spyOn(loop, "callLlm").mockImplementation(async () => JSON.stringify(stepsB[callsB++] ?? stepsB[3]));
  const resB = await runAgentLoop([{ role: "user", content: "edit app and check helper" }], {
    cwd,
    maxSteps: 12,
    budget: { maxExtensions: 0 },
    tools: { write: DEFAULT_TOOLS.write, bash: DEFAULT_TOOLS.bash },
  });
  expect(resB.done).toBe(false);
  expect(resB.completionRejected).toBe(true);
});
