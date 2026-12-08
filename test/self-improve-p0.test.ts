import { describe, test, expect, afterEach } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { routePrompt } from "../src/agent/prompt-router";
import {
  createJeoWorkflow,
  createInitialJeoWorkflowState,
  resolveRuntimeModel,
  MemoryCheckpointer,
  StreamProcessor,
  GoalFlowDataAdapter,
  type JeoWorkflowState,
} from "../src/agent/goalflow";
import { loadRecentTraces } from "../src/agent/dev/trace-collector";
import { runHarness2OfflineEvolution } from "../src/agent/dev/harness2-offline";
import { recordFailedAttempt } from "../src/agent/memory";

const tempDirs: string[] = [];
const originalFetch = globalThis.fetch;
const originalQevUrl = process.env.JEO_QEV_URL;
const originalQevRouter = process.env.JEO_QEV_ROUTER;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  globalThis.fetch = originalFetch;
  if (originalQevUrl === undefined) delete process.env.JEO_QEV_URL;
  else process.env.JEO_QEV_URL = originalQevUrl;
  if (originalQevRouter === undefined) delete process.env.JEO_QEV_ROUTER;
  else process.env.JEO_QEV_ROUTER = originalQevRouter;

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("P0 Self-Improvement Foundation", () => {
  test("P0.1: routePrompt Qev escalation sends 'high' (never 'architectural') and accepts 'high'", async () => {
    let capturedOptions: unknown = null;
    process.env.JEO_QEV_URL = "http://127.0.0.1:18017/v1/systemone";
    delete process.env.JEO_QEV_ROUTER;

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        questions?: { tier?: { options?: string[] } };
      };
      capturedOptions = body.questions?.tier?.options ?? null;
      return new Response(
        JSON.stringify({
          answers: {
            tier: {
              choice: "high",
              probabilities: { trivial: 0.05, standard: 0.15, high: 0.72, complex: 0.08 },
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const decision = await routePrompt("Adjust this parser edge case cleanly", {
      defaultModel: "claude-sonnet-4-6",
      roles: { high: "claude-sonnet-5-5" },
      routing: { enabled: true, confidenceThreshold: 0.99 },
    });

    expect(capturedOptions).toEqual(["trivial", "standard", "high", "complex"]);
    expect(decision).not.toBeNull();
    expect(decision!.tier).toBe("high");
    expect(decision!.source).toBe("llm");
  });

  test("P0.2 & P0.3: GoalFlow coding_agent resolves virtual model alias, injects full harness prompt, persists trace, and records stall lessons", async () => {
    const cwd = await makeTempDir("jeo-p0-wf-");
    await fs.writeFile(path.join(cwd, "AGENTS.md"), "# Project Rule\nAlways verify before done.\n", "utf-8");
    await recordFailedAttempt(cwd, {
      title: "Repo Test Runner",
      description: "Use bun test for unit verification",
      body: "Always run bun test after edits.",
      tags: ["parser", "verification", "bun"],
    });

    expect(resolveRuntimeModel("jeo-coding")).toBeUndefined();
    expect(resolveRuntimeModel("jeo-spec-first")).toBeUndefined();
    expect(resolveRuntimeModel("gpt-5.5")).toBe("gpt-5.5");

    let capturedModel: string | undefined = "sentinel";
    let capturedSystemPrompt = "";

    const wf = createJeoWorkflow({
      jevGuard: false,
      traceEnabled: true,
      enableLearning: true,
      runners: {
        codingLoop: async (_history, opts) => {
          capturedModel = opts.model;
          capturedSystemPrompt = opts.systemPrompt ?? "";
          await opts.events?.onStep?.(1);
          opts.events?.onAssistant?.('{"tool":"bash","arguments":{"command":"bun test"}}', {
            tool: "bash",
            arguments: { command: "bun test" },
          });
          await opts.events?.onBeforeTools?.("{}");
          opts.events?.onToolResult?.("bash", true, "3 pass\n0 fail");
          return {
            done: false,
            steps: 1,
            stopClass: "repeat",
            doneReason: "Repeated tool call while testing",
          };
        },
      },
    });

    const checkpointer = new MemoryCheckpointer<JeoWorkflowState>();
    const initial = createInitialJeoWorkflowState({
      prompt: "Run deep-interview verification on parser",
      cwd,
      model: "jeo-coding",
      workflow: "coding",
      autoApprove: true,
    });

    const adapter = new GoalFlowDataAdapter();
    await adapter.execute(new StreamProcessor().process(wf.stream(initial, { checkpointer, runId: "p0-run-1" })));
    const cp = await checkpointer.load("p0-run-1");
    expect(cp?.state.stageResults.coding_agent?.ok).toBe(false);
    expect(capturedModel).toBeUndefined();
    expect(capturedSystemPrompt).toContain("You are the jeo-code GoalFlow Coding Agent.");
    expect(capturedSystemPrompt).toContain("Always verify before done.");
    expect(capturedSystemPrompt).toContain("Repo Test Runner");

    const traces = await loadRecentTraces(cwd, { domain: "goalflow-coding" });
    expect(traces).toHaveLength(1);
    expect(traces[0]!.verificationRuns).toBe(1);
    expect(traces[0]!.verificationPassed).toBe(true);
    expect(traces[0]!.failureTags).toContain("repeat_stop");

    const failedDir = await fs.readdir(path.join(cwd, ".jeo", "memory", "failed"));
    expect(failedDir.length).toBeGreaterThan(0);
  });

  test("P0.4: runHarness2OfflineEvolution invokes default proposer when custom proposers are omitted", async () => {
    const cwd = await makeTempDir("jeo-p0-offline-");
    const wtCwd = await makeTempDir("jeo-p0-offline-wt-");
    let defaultProposerCalls = 0;

    const res = await runHarness2OfflineEvolution(
      cwd,
      {
        domain: "p0-offline",
        mode: "parallel",
        k: 1,
        probeCommands: ["check1"],
      },
      {
        createWorktree: async () => wtCwd,
        removeWorktree: async () => {},
        defaultPropose: async (_wt, cand) => {
          defaultProposerCalls++;
          expect(cand.proposalPrompt.length).toBeGreaterThan(0);
        },
        captureDiff: async () => ({
          patch: "diff --git a/x.ts b/x.ts\n+fix",
          diffStat: " x.ts | 1 +",
        }),
        runProbe: async (targetCwd) => ({
          passedChecks: targetCwd === cwd ? 0 : 1,
          totalChecks: 1,
          checkStatuses: { check1: targetCwd !== cwd },
          budgetOk: true,
          totalDisciplineChars: 3400,
          commandResults: [{ command: "check1", exitCode: targetCwd === cwd ? 1 : 0, durationMs: 1, output: "ok" }],
        }),
        evaluateBudget: async () => true,
        applyPatch: async () => {},
      },
    );

    expect(defaultProposerCalls).toBe(1);
    expect(res.adoptedCandidates).toHaveLength(1);
  });
});
