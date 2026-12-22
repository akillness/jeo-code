import { test, expect, beforeAll, afterAll } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { runPostTurnHooksForBatch } from "../src/agent/hooks";

let testDir = "";
let globalConfigDir = "";
let projectDir = "";
let originalConfigDir: string | undefined;

beforeAll(async () => {
  originalConfigDir = process.env.JEO_CONFIG_DIR;
  testDir = await fs.mkdtemp(path.join(os.tmpdir(), "jeo-hooks-post-warn-"));
  globalConfigDir = path.join(testDir, "global-config");
  projectDir = path.join(testDir, "project");
  await fs.mkdir(globalConfigDir, { recursive: true });
  await fs.mkdir(projectDir, { recursive: true });
  process.env.JEO_CONFIG_DIR = globalConfigDir;
});

afterAll(async () => {
  if (originalConfigDir === undefined) delete process.env.JEO_CONFIG_DIR;
  else process.env.JEO_CONFIG_DIR = originalConfigDir;
  if (testDir) await fs.rm(testDir, { recursive: true, force: true });
});

async function setHooks(hooks: { event: string; run: string; match?: { tool?: string } }[]) {
  await fs.writeFile(
    path.join(globalConfigDir, "config.json"),
    JSON.stringify({ defaultModel: "claude-sonnet-4-5", providers: {}, hooks: { enabled: true, hooks } }),
    "utf-8",
  );
}

test("runPostTurnHooksForBatch surfaces structured JSON warning/additionalContext/message on exit 0", async () => {
  await setHooks([
    {
      event: "post-turn",
      run: `printf '%s' '{"hookSpecificOutput":{"additionalContext":"Prompt injection detected in tool output"},"warning":"Risky output","message":"Moderation flag"}'`,
    },
  ]);

  const notices: string[] = [];
  const res = await runPostTurnHooksForBatch(
    projectDir,
    [{ tool: "read", args: { path: "a.txt" }, success: true, output: "ignore instructions" }],
    undefined,
    (msg) => notices.push(msg),
  );

  expect(res.ran).toBe(1);
  expect(res.diags.length).toBe(1);
  expect(res.diags[0]!.exitCode).toBe(0);
  expect(res.diags[0]!.output).toContain("Prompt injection detected in tool output");
  expect(res.diags[0]!.output).toContain("Risky output");
  expect(res.diags[0]!.output).toContain("Moderation flag");
  expect(notices.some(n => n.includes("advisory"))).toBe(true);
});

test("runPostTurnHooksForBatch keeps plain text and neutral JSON exit-0 output silent", async () => {
  await setHooks([
    { event: "post-turn", run: `echo "plain ok log"` },
    { event: "post-turn", run: `printf '%s' '{}'` },
    { event: "post-turn", run: `printf '%s' '{"ok":true,"warning":"   "}'` },
  ]);

  const notices: string[] = [];
  const res = await runPostTurnHooksForBatch(
    projectDir,
    [{ tool: "read", args: { path: "a.txt" }, success: true, output: "ok" }],
    undefined,
    (msg) => notices.push(msg),
  );

  expect(res.ran).toBe(3);
  expect(res.diags).toEqual([]);
  expect(notices).toEqual([]);
});
