import { describe, test, expect, afterEach } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createAgentServer, type AgentServerInstance } from "../src/server/agent-api";
import {
  lintBrief,
  archiveBrief,
  detectRecurringBriefs,
  initTasteFile,
  recordDecisionEvent,
  loadDecisionEvents,
  runTwoStageTasteGate,
  extractHiddenRules,
  resolveCrossLabJudgeModel,
  initEvalSuite,
  addEvalCase,
  computeEvalLockHash,
  gradeCaseBinary,
  evaluateRatchetGate,
  runSkillEvalRatchet,
  runBlindABComparison,
  runRuleAblation,
} from "../src/agent/self-improve";
import { matchLessonToSkill, recordSkillLesson, skillFilePath } from "../src/agent/skill-lessons";
import type { Config } from "../src/agent/state";

const tempDirs: string[] = [];
let server: AgentServerInstance | undefined;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (server) {
    server.close();
    server = undefined;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("P1 Structured Brief, Taste/Editor & Cross-Lab Binary Eval", () => {
  test("P1.1: lintBrief + HTTP briefGate 202 brief_clarification -> resume -> archive & recurring detection", async () => {
    const cwd = await makeTempDir("jeo-p1-brief-");

    const lint = lintBrief({ goal: "Write November investor update", maxQuestions: 4 });
    expect(lint.ok).toBe(false);
    expect(lint.score).toBe(1);
    expect(lint.missingSlots).toEqual(["context", "doneCriteria", "avoid", "verification"]);
    expect(lint.suggestedQuestions).toHaveLength(4);

    let capturedPrompt = "";
    server = createAgentServer({
      port: 0,
      hostname: "127.0.0.1",
      jevGuard: false,
      defaultWorkflow: "coding",
      workflowRunners: {
        codingLoop: async (history) => {
          capturedPrompt = String(history[0]?.content ?? "");
          return { done: true, steps: 1, doneReason: "Done investor update" };
        },
      },
    });

    const runRes = await fetch(`${server.url}/v1/workflows/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cwd,
        workflow: "coding",
        briefGate: true,
        brief: {
          title: "Investor Update",
          category: "investor-update",
          goal: "Write November investor update for bridge round",
        },
      }),
    });
    expect(runRes.status).toBe(202);
    const runJson = (await runRes.json()) as {
      runId: string;
      status: string;
      pendingInterrupt?: { kind?: string; data?: { missingSlots?: string[]; questions?: string[] } };
    };
    expect(runJson.status).toBe("interrupted");
    expect(runJson.pendingInterrupt?.kind).toBe("brief_clarification");
    expect(runJson.pendingInterrupt?.data?.missingSlots).toContain("doneCriteria");

    const resumeRes = await fetch(`${server.url}/v1/workflows/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        runId: runJson.runId,
        decision: "approve",
        input: "Under 300 words, cite metrics/nov.csv, avoid adjectives.",
      }),
    });
    expect(resumeRes.status).toBe(200);
    const resumeJson = (await resumeRes.json()) as { status: string };
    expect(resumeJson.status).toBe("completed");
    expect(capturedPrompt).toContain("Under 300 words, cite metrics/nov.csv");

    // Archive a second brief in the same category and verify recurring brief detection
    await archiveBrief(cwd, {
      title: "December Investor Update",
      category: "investor-update",
      goal: "Write December investor update",
    });
    const recurring = await detectRecurringBriefs(cwd, 2);
    expect(recurring).toHaveLength(1);
    expect(recurring[0]!.category).toBe("investor-update");
    expect(recurring[0]!.count).toBe(2);
  });

  test("P1.2: taste.md, approve_gate decision logging, hidden rule extraction & 2-stage Jev/Editor critic", async () => {
    const cwd = await makeTempDir("jeo-p1-taste-");
    await initTasteFile(cwd);

    // Verify approve_gate reject persists to rejections.jsonl via real HTTP server
    server = createAgentServer({
      port: 0,
      hostname: "127.0.0.1",
      jevGuard: false,
      defaultWorkflow: "spec-first",
      workflowRunners: {
        deepInterview: async () => ({ ok: true, seedPath: ".jeo/seed.json" }),
        ralplan: async () => ({ ok: true, planPath: ".jeo/plan.json" }),
        approve: async () => ({ ok: true, reason: "ok" }),
        team: async () => ({ ok: true, reason: "ok" }),
        ultragoal: async () => ({ ok: true, reason: "ok" }),
      },
    });

    const r1 = await fetch(`${server.url}/v1/workflows/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd, workflow: "spec-first", prompt: "Build feature X" }),
    });
    const j1 = (await r1.json()) as { runId: string };
    // Resume deep_interview -> hits approve_gate
    const r2 = await fetch(`${server.url}/v1/workflows/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: j1.runId, decision: "approve", input: "Scope A" }),
    });
    expect(r2.status).toBe(202);

    // Reject at approve_gate
    const r3 = await fetch(`${server.url}/v1/workflows/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        runId: j1.runId,
        decision: "reject",
        feedback: "Missing quantitative test plan",
      }),
    });
    expect(r3.status).toBe(200);

    const events = await loadDecisionEvents(cwd, 10);
    expect(events.some((e) => e.decision === "reject" && e.reason.includes("Missing quantitative"))).toBe(true);

    // Add more decisions and verify implicit rule extraction
    const d2 = await recordDecisionEvent(cwd, {
      decision: "reject",
      source: "cli",
      reason: "Used unverified adjective 'exciting month'",
      quote: "It was an exciting month!",
    });
    const extracted = await extractHiddenRules(cwd, {
      llmCall: async () =>
        JSON.stringify({
          rules: [
            {
              rule: "Never open updates with promotional adjectives like 'exciting month'.",
              category: "never",
              evidenceIds: [d2.id],
              rationale: "Explicitly rejected twice.",
            },
          ],
        }),
    });
    expect(extracted.decisionsAnalyzed).toBeGreaterThanOrEqual(2);
    expect(extracted.rules).toHaveLength(1);
    expect(extracted.rules[0]!.evidenceIds).toContain(d2.id);

    // Two-stage gate: Stage 1 fast-pass on high Jev noul
    const fastPass = await runTwoStageTasteGate({
      cwd,
      output: "Verified metrics: MRR $120k per metrics/nov.csv.",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ answers: { taste_pass: { noul: 0.91 } } }), {
          status: 200,
        })) as unknown as typeof fetch,
      llmCall: async () => {
        throw new Error("Should not escalate to LLM on fast-pass");
      },
    });
    expect(fastPass.verdict).toBe("SHIP");
    expect(fastPass.stage).toBe("jev-fast-pass");

    // Stage 1 uncertain (0.50) -> escalates to Stage 2 no-rewrite Cross-Lab Editor
    const escalated = await runTwoStageTasteGate({
      cwd,
      output: "We had an exciting month and growth doubled!",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ answers: { taste_pass: { noul: 0.5 } } }), {
          status: 200,
        })) as unknown as typeof fetch,
      llmCall: async (msgs) => {
        expect(msgs[0]!.content).toContain("DO NOT rewrite anything");
        return JSON.stringify({
          verdict: "REVISE",
          violations: [
            {
              quote: "exciting month and growth doubled!",
              rule: "Never guess numbers or use fluff",
              reason: "No CSV citation for 'doubled'.",
            },
          ],
          summary: "Needs cited metrics.",
        });
      },
    });
    expect(escalated.stage).toBe("cross-lab-editor");
    expect(escalated.verdict).toBe("REVISE");
    expect(escalated.violations[0]!.quote).toContain("exciting month");
  });

  test("P1.3: cross-lab judge, binary PASS/FAIL, lock hash, cost gate, ratchet + holdout, blind AB & ablation", async () => {
    const cwd = await makeTempDir("jeo-p1-eval-");
    const cfg = {
      providers: { anthropic: "sk-ant-test", openai: "sk-openai-test" },
      defaultModel: "claude-sonnet-4-6",
    } as Config;
    const judge = await resolveCrossLabJudgeModel("claude-sonnet-4-6", cfg);
    expect(judge.crossLab).toBe(true);
    expect(judge.workerProvider).toBe("anthropic");
    expect(judge.judgeProvider).toBe("openai");

    await initEvalSuite(cwd, "weekly-update", {
      questions: ["Are numbers exact?", "Does it avoid banned fluff?"],
    });
    await addEvalCase(cwd, "weekly-update", {
      caseId: "case-1",
      input: "Write update from CSV: ARR=100k",
      great: "ARR is 100k.",
      notes: "Must cite 100k.",
    });
    await addEvalCase(cwd, "weekly-update", {
      caseId: "case-2",
      input: "Write update without fluff",
      great: "Revenue 50k.",
      notes: "No 'exciting'.",
    });
    await addEvalCase(cwd, "weekly-update", {
      caseId: "holdout-1",
      input: "Write holdout update: NRR=110%",
      great: "NRR is 110%.",
      notes: "Holdout generalization check.",
      holdout: true,
    });

    const lockBefore = await computeEvalLockHash(cwd, "weekly-update");

    // Binary grader treats uncertain / malformed as FAIL
    const uncertainGrade = await gradeCaseBinary({
      evalCase: { id: "x", holdout: false, input: "in", great: "", notes: "", dir: cwd },
      output: "maybe",
      questions: ["Q1", "Q2"],
      llmCall: async () =>
        JSON.stringify({
          results: [
            { index: 1, verdict: "PASS", reason: "ok" },
            { index: 2, verdict: "MAYBE", reason: "uncertain" },
          ],
        }),
    });
    expect(uncertainGrade.passed).toBe(false);
    expect(uncertainGrade.criteria[1]!.verdict).toBe("FAIL");

    // Cost gate rejects +2% pass rate when cost > 1.5x
    const costGate = evaluateRatchetGate(
      { passRate: 0.5, avgTokens: 100, avgDurationMs: 100, lockHash: lockBefore },
      { passRate: 0.52, avgTokens: 210, avgDurationMs: 110, lockHash: lockBefore },
    );
    expect(costGate.adopt).toBe(false);
    expect(costGate.reason).toContain("exceeds ceiling");

    // Seed target skill file
    const targetSkill = skillFilePath(cwd, "weekly-update");
    await fs.mkdir(path.dirname(targetSkill), { recursive: true });
    await fs.writeFile(
      targetSkill,
      "# weekly-update\n- Always cite ARR.\n- Unused legacy bullet.\n",
      "utf-8",
    );

    let roundCall = 0;
    const ratchet = await runSkillEvalRatchet(cwd, "weekly-update", {
      maxIterations: 3,
      targetPassRate: 0.95,
      runsPerCase: 1,
      judgeModel: "gpt-5.5",
      executeCase: async (evalCase, skillText) => {
        const hasV2 = skillText.includes("Cite exact numbers");
        const hasBloated = skillText.includes("BLOAT");
        if (hasBloated) {
          return { output: `BAD`, tokens: 900, durationMs: 20 };
        }
        if (evalCase.id === "case-1" || evalCase.id === "holdout-1") {
          return { output: `PASS:${evalCase.id}`, tokens: 120, durationMs: 20 };
        }
        return {
          output: hasV2 ? `PASS:${evalCase.id}` : `FAIL:${evalCase.id}`,
          tokens: 120,
          durationMs: 20,
        };
      },
      proposeEdit: async ({ currentSkillText }) => {
        roundCall++;
        if (roundCall === 1) {
          return {
            summary: "Bloated regression edit",
            updatedSkillText: currentSkillText + "\n- BLOAT\n",
          };
        }
        return {
          summary: "Add exact-number instruction",
          updatedSkillText: currentSkillText + "\n- Cite exact numbers and avoid fluff.\n",
        };
      },
      llmCall: async (msgs) => {
        const userText = String(msgs[1]?.content ?? "");
        const pass = userText.includes("[CANDIDATE OUTPUT]\nPASS:");
        return JSON.stringify({
          results: [
            { index: 1, verdict: pass ? "PASS" : "FAIL", reason: pass ? "exact" : "missing" },
            { index: 2, verdict: pass ? "PASS" : "FAIL", reason: pass ? "clean" : "fluff" },
          ],
        });
      },
    });

    expect(ratchet.initialPassRate).toBe(0.5);
    expect(ratchet.finalPassRate).toBe(1.0);
    expect(ratchet.holdoutPassRate).toBe(1.0);
    expect(ratchet.earlyStopped).toBe(true);
    expect(ratchet.history[0]!.kept).toBe(false);
    expect(ratchet.history[1]!.kept).toBe(true);
    const logMd = await fs.readFile(ratchet.logPath, "utf-8");
    expect(logMd).toContain("[REVERT]");
    expect(logMd).toContain("[KEEP]");

    // Blind A/B maps OPTION_1 / OPTION_2 back to A / B cleanly even when flipped (seed=1)
    const ab = await runBlindABComparison({
      input: "test",
      outputA: "Draft A",
      outputB: "Draft B",
      seed: 1,
      llmCall: async () => JSON.stringify({ choice: "OPTION_1", reason: "Concise" }),
    });
    expect(ab.presentedOrder).toEqual(["B", "A"]);
    expect(ab.winner).toBe("B");

    // Ablation flags dead-weight rule whose removal doesn't reduce pass rate
    const ablation = await runRuleAblation(
      cwd,
      "weekly-update",
      "- Essential rule.\n- Dead weight rule.\n",
      {
        executeCase: async (c, txt) => ({
          output: txt.includes("Essential rule") ? `PASS:${c.id}` : `FAIL:${c.id}`,
          tokens: 50,
          durationMs: 5,
        }),
        llmCall: async (msgs) => {
          const pass = String(msgs[1]?.content ?? "").includes("[CANDIDATE OUTPUT]\nPASS:");
          return JSON.stringify({
            results: [
              { index: 1, verdict: pass ? "PASS" : "FAIL", reason: "ok" },
              { index: 2, verdict: pass ? "PASS" : "FAIL", reason: "ok" },
            ],
          });
        },
      },
    );
    const dead = ablation.findings.find((f) => f.removedLine.includes("Dead weight"));
    expect(dead?.deadWeight).toBe(true);
  });

  test("P1.4: matchLessonToSkill matches custom .jeo/skills and recordSkillLesson appends dated bullet", async () => {
    const cwd = await makeTempDir("jeo-p1-skill-");
    const customPath = skillFilePath(cwd, "investor-memo");
    await fs.mkdir(path.dirname(customPath), { recursive: true });
    await fs.writeFile(
      customPath,
      "---\nname: investor-memo\ndescription: Monthly investor bridge update memo\n---\n\n1. Read CSV.\n",
      "utf-8",
    );

    expect(matchLessonToSkill("investor-memo failed bridge update", cwd)).toBe("investor-memo");
    const res = await recordSkillLesson(cwd, "investor-memo bridge memo stalled", {
      kind: "anti-pattern",
      title: "Do not cite stale CSV",
      detail: "Always check file mtime before citing numbers",
    });
    expect(res.appended).toBe(true);
    expect(res.skill).toBe("investor-memo");

    const updated = await fs.readFile(customPath, "utf-8");
    expect(updated).toMatch(/Always check file mtime before citing numbers \[\d{4}-\d{2}-\d{2}\]/);
  });
});
