import { describe, test, expect, afterEach } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createAgentServer, type AgentServerInstance } from "../src/server/agent-api";
import { loadRecentTraces } from "../src/agent/dev/trace-collector";
import { recordFailedAttempt } from "../src/agent/memory";
import {
  addEvalCase,
  detectRecurringBriefs,
  initEvalSuite,
  initTasteFile,
  loadDecisionEvents,
  loadTasteFile,
  loadTrustState,
  runDreamReview,
} from "../src/agent/self-improve";
import { skillFilePath } from "../src/agent/skill-lessons";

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

describe("P2 Compounding Automation E2E", () => {
  test("Full compounding loop (A->H): Brief HITL -> Trace -> Rejection -> Taste -> Eval Ratchet -> Dream -> 10-streak Trust Promotion -> Auto-Apply", async () => {
    const cwd = await makeTempDir("jeo-p2-e2e-");
    await initTasteFile(cwd);

    // Seed an unverified (stale) OKF concept so memory audit detects it during Dream Review
    await recordFailedAttempt(cwd, {
      title: "Legacy CSV parser quirk",
      description: "Old parser note never re-verified",
      body: "Always check header encoding.",
      tags: ["csv", "parser"],
    });

    // Seed eval suite + target skill for Step E
    await initEvalSuite(cwd, "investor-update", {
      questions: ["Does it cite verified CSV numbers?", "Does it avoid promotional adjectives?"],
    });
    await addEvalCase(cwd, "investor-update", {
      caseId: "c1",
      input: "Draft November update from metrics/nov.csv",
      great: "MRR $120k (metrics/nov.csv).",
      notes: "Exact citation required.",
    });
    await addEvalCase(cwd, "investor-update", {
      caseId: "h1",
      input: "Draft holdout update from metrics/dec.csv",
      great: "MRR $135k (metrics/dec.csv).",
      notes: "Holdout generalization.",
      holdout: true,
    });
    const skillTarget = skillFilePath(cwd, "investor-update");
    await fs.mkdir(path.dirname(skillTarget), { recursive: true });
    await fs.writeFile(skillTarget, "# investor-update\n- Read metrics CSV.\n", "utf-8");

    let ratchetStep = 0;
    let extractCallCount = 0;
    server = createAgentServer({
      port: 0,
      hostname: "127.0.0.1",
      cwd,
      jevGuard: false,
      traceEnabled: true,
      enableLearning: true,
      workflowRunners: {
        codingLoop: async (_history, opts) => {
          await opts.events?.onStep?.(1);
          opts.events?.onAssistant?.('{"tool":"bash","arguments":{"command":"bun test"}}', {
            tool: "bash",
            arguments: { command: "bun test" },
          });
          await opts.events?.onBeforeTools?.("{}");
          opts.events?.onToolResult?.("bash", true, "2 pass\n0 fail");
          return { done: true, steps: 1, doneReason: "Updated investor report with CSV." };
        },
        deepInterview: async () => ({ ok: true, seedPath: ".jeo/seed.json" }),
        ralplan: async () => ({ ok: true, planPath: ".jeo/plan.json" }),
        approve: async () => ({ ok: true, reason: "approved" }),
        team: async () => ({ ok: true, reason: "executed" }),
        ultragoal: async () => ({ ok: true, reason: "verified" }),
      },
      selfImproveDeps: {
        fetchImpl: (async () =>
          new Response(JSON.stringify({ answers: { taste_pass: { noul: 0.45 } } }), {
            status: 200,
          })) as unknown as typeof fetch,
        llmCall: async (msgs) => {
          const sys = String(msgs[0]?.content ?? "");
          const usr = String(msgs[1]?.content ?? "");
          if (sys.includes("separated Editor Critic")) {
            return JSON.stringify({
              verdict: "REVISE",
              violations: [
                {
                  quote: "exciting growth",
                  rule: "Never use unverified promotional adjectives",
                  reason: "Replace with exact CSV metric.",
                },
              ],
              summary: "Replace fluff with verified metric.",
            });
          }
          if (sys.includes("binary eval grader")) {
            const pass = usr.includes("[CANDIDATE OUTPUT]\nVERIFIED:");
            return JSON.stringify({
              results: [
                { index: 1, verdict: pass ? "PASS" : "FAIL", reason: pass ? "ok" : "missing csv" },
                { index: 2, verdict: pass ? "PASS" : "FAIL", reason: pass ? "ok" : "fluff" },
              ],
            });
          }
          if (sys.includes("Analyze taste.md")) {
            extractCallCount++;
            return JSON.stringify({
              rules: [
                {
                  rule:
                    extractCallCount === 1
                      ? "Always include exact CSV numbers and avoid unsupported claims"
                      : `Auto-applied rule ${extractCallCount}: cite verified source path`,
                  category: "never",
                  evidenceIds: ["dec-e2e"],
                  rationale: "Repeatedly rejected missing numeric citations.",
                },
              ],
            });
          }
          return JSON.stringify({ ok: true });
        },
        executeCase: async (c, skillText) => ({
          output: skillText.includes("Cite exact CSV") ? `VERIFIED:${c.id}` : `DRAFT:${c.id}`,
          tokens: 100,
          durationMs: 10,
        }),
        proposeEdit: async ({ currentSkillText }) => {
          ratchetStep++;
          return {
            summary: `Ratchet step ${ratchetStep}: require CSV citation`,
            updatedSkillText: currentSkillText + "\n- Cite exact CSV figures without adjectives.\n",
          };
        },
      },
    });

    // Step A: Incomplete brief with briefGate=true -> 202 -> resume -> trace + archive
    const runA = await fetch(`${server.url}/v1/workflows/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cwd,
        workflow: "coding",
        briefGate: true,
        brief: {
          title: "November Investor Update",
          category: "investor-update",
          goal: "Send November investor update",
        },
      }),
    });
    expect(runA.status).toBe(202);
    const jsonA = (await runA.json()) as {
      runId: string;
      pendingInterrupt?: { kind?: string };
    };
    expect(jsonA.pendingInterrupt?.kind).toBe("brief_clarification");

    const resA = await fetch(`${server.url}/v1/workflows/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        runId: jsonA.runId,
        decision: "approve",
        input: "Use metrics/nov.csv, under 250 words, run bun test",
      }),
    });
    expect(resA.status).toBe(200);
    const traces = await loadRecentTraces(cwd);
    expect(traces.length).toBeGreaterThanOrEqual(1);

    // Step B: Repeat a second brief in the same category -> detectRecurringBriefs
    await fetch(`${server.url}/v1/workflows/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cwd,
        workflow: "coding",
        autoApprove: true,
        brief: {
          title: "December Investor Update",
          category: "investor-update",
          goal: "Send December investor update",
          context: "metrics/dec.csv",
          doneCriteria: "Under 250 words",
          avoid: "Adjectives",
          verification: "Check CSV",
        },
      }),
    });
    const recurring = await detectRecurringBriefs(cwd, 2);
    expect(recurring.some((r) => r.category === "investor-update")).toBe(true);

    // Step C: spec-first approve_gate reject -> persists to .jeo/memory/rejections.jsonl
    const runC = await fetch(`${server.url}/v1/workflows/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd, workflow: "spec-first", prompt: "Ship billing module" }),
    });
    const jC = (await runC.json()) as { runId: string };
    await fetch(`${server.url}/v1/workflows/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: jC.runId, decision: "approve", input: "OK" }),
    });
    const rejRes = await fetch(`${server.url}/v1/workflows/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        runId: jC.runId,
        decision: "reject",
        feedback: "수치 근거 없음",
      }),
    });
    expect(rejRes.status).toBe(200);
    const decisions = await loadDecisionEvents(cwd, 10);
    expect(decisions.some((d) => d.reason.includes("수치 근거 없음"))).toBe(true);

    // Step D: POST /v1/self-improve/taste/review -> Jev uncertain -> Cross-Lab Editor REVISE
    const tasteRes = await fetch(`${server.url}/v1/self-improve/taste/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cwd,
        output: "We saw exciting growth this month.",
        task: "Investor update",
      }),
    });
    expect(tasteRes.status).toBe(200);
    const tasteJson = (await tasteRes.json()) as {
      verdict: string;
      stage: string;
      violations: Array<{ quote: string }>;
    };
    expect(tasteJson.stage).toBe("cross-lab-editor");
    expect(tasteJson.verdict).toBe("REVISE");
    expect(tasteJson.violations[0]!.quote).toContain("exciting growth");

    // Step E: POST /v1/self-improve/eval/run with ratchet=true & runsPerCase=3
    const evalRes = await fetch(`${server.url}/v1/self-improve/eval/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cwd,
        skill: "investor-update",
        runsPerCase: 3,
        ratchet: true,
        maxIterations: 3,
      }),
    });
    expect(evalRes.status).toBe(200);
    const evalJson = (await evalRes.json()) as {
      initialPassRate: number;
      finalPassRate: number;
      holdoutPassRate: number;
      logPath: string;
    };
    expect(evalJson.initialPassRate).toBe(0);
    expect(evalJson.finalPassRate).toBe(1);
    expect(evalJson.holdoutPassRate).toBe(1);
    expect(await fs.readFile(evalJson.logPath, "utf-8")).toContain("[KEEP]");

    // Step F: POST /v1/self-improve/dream -> generates proposals WITHOUT modifying live taste.md
    const tasteBeforeDream = await loadTasteFile(cwd);
    const dreamRes = await fetch(`${server.url}/v1/self-improve/dream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cwd,
        date: "2026-12-08",
        minRejectionsForTaste: 1,
      }),
    });
    expect(dreamRes.status).toBe(200);
    const dreamJson = (await dreamRes.json()) as {
      pendingCount: number;
      autoAppliedCount: number;
      markdownPath: string;
      report: {
        proposals: Array<{ id: string; category: string; status: string; title: string }>;
      };
    };
    expect(dreamJson.autoAppliedCount).toBe(0);
    expect(dreamJson.pendingCount).toBeGreaterThanOrEqual(2);
    expect(await loadTasteFile(cwd)).toBe(tasteBeforeDream);
    expect(await fs.readFile(dreamJson.markdownPath, "utf-8")).toContain("Nightly Dream Review");

    // Step G: Approve taste_rule proposal via API -> updates live taste.md and starts trust streak
    const tasteProp = dreamJson.report.proposals.find((p) => p.category === "taste_rule");
    expect(tasteProp).toBeDefined();
    const decide1 = await fetch(`${server.url}/v1/self-improve/proposals/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cwd,
        proposalId: tasteProp!.id,
        decision: "approve",
        edited: false,
      }),
    });
    expect(decide1.status).toBe(200);
    const dec1Json = (await decide1.json()) as {
      applied: boolean;
      promotedToAuto: boolean;
      trustEntry: { mode: string; consecutiveUneditedApprovals: number };
    };
    expect(dec1Json.applied).toBe(true);
    expect(dec1Json.trustEntry.mode).toBe("draft");
    expect(dec1Json.trustEntry.consecutiveUneditedApprovals).toBe(1);
    expect(await loadTasteFile(cwd)).toContain("Always include exact CSV numbers");

    // Drive streak from 1..9 (stays draft) to 10 (promotes taste_rule -> auto!)
    for (let i = 2; i <= 10; i++) {
      const ruleText = `Rule streak ${i}: verify citations before reply`;
      const day = `2026-12-${String(i + 8).padStart(2, "0")}`;
      const dr = await runDreamReview(cwd, {
        date: day,
        minRejectionsForTaste: 1,
        llmCall: async () =>
          JSON.stringify({
            rules: [
              {
                rule: ruleText,
                category: "always",
                evidenceIds: ["dec-streak"],
                rationale: "Consistency check",
              },
            ],
          }),
      });
      const p = dr.report.proposals.find((x) => x.category === "taste_rule" && x.title === ruleText);
      expect(p).toBeDefined();
      const dRes = await fetch(`${server.url}/v1/self-improve/proposals/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, proposalId: p!.id, decision: "approve" }),
      });
      const dJson = (await dRes.json()) as {
        promotedToAuto: boolean;
        trustEntry: { mode: string; consecutiveUneditedApprovals: number };
      };
      if (i < 10) {
        expect(dJson.trustEntry.mode).toBe("draft");
        expect(dJson.promotedToAuto).toBe(false);
      } else {
        expect(dJson.trustEntry.mode).toBe("auto");
        expect(dJson.promotedToAuto).toBe(true);
      }
    }

    const trustAfter10 = await loadTrustState(cwd);
    expect(trustAfter10.taste_rule?.mode).toBe("auto");
    expect(trustAfter10.skill_draft?.mode ?? "draft").toBe("draft");

    // Add a new unpromoted recurring brief category so next dream has both a promoted
    // taste_rule AND an unpromoted skill_draft
    await fetch(`${server.url}/v1/workflows/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cwd,
        workflow: "coding",
        autoApprove: true,
        brief: { title: "Weekly Triage 1", category: "weekly-triage", goal: "Triage bugs" },
      }),
    });
    await fetch(`${server.url}/v1/workflows/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cwd,
        workflow: "coding",
        autoApprove: true,
        brief: { title: "Weekly Triage 2", category: "weekly-triage", goal: "Triage bugs" },
      }),
    });

    // Now run POST /v1/self-improve/dream with autoApplyTrusted=true
    // -> taste_rule MUST auto-apply, while unpromoted skill_draft MUST stay pending!
    const autoDreamRes = await fetch(`${server.url}/v1/self-improve/dream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cwd,
        date: "2026-12-20",
        autoApplyTrusted: true,
        minRejectionsForTaste: 1,
      }),
    });
    expect(autoDreamRes.status).toBe(200);
    const autoDreamJson = (await autoDreamRes.json()) as {
      autoAppliedCount: number;
      report: {
        proposals: Array<{ category: string; status: string; title: string }>;
      };
    };
    const autoTaste = autoDreamJson.report.proposals.find((p) => p.category === "taste_rule");
    const pendingSkillDraft = autoDreamJson.report.proposals.find(
      (p) => p.category === "skill_draft" && p.title.includes("weekly-triage"),
    );
    expect(autoTaste?.status).toBe("auto_applied");
    expect(pendingSkillDraft?.status).toBe("pending");
    expect(autoDreamJson.autoAppliedCount).toBeGreaterThanOrEqual(1);
    expect(await loadTasteFile(cwd)).toContain("Auto-applied rule 2: cite verified source path");

    // Step H: Verify CLI --help smoke runs
    for (const cmd of ["taste", "eval-suite", "dream"]) {
      const proc = Bun.spawnSync(["bun", "run", "src/cli.ts", cmd, "--help"], {
        cwd: process.cwd(),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.exitCode).toBe(0);
      expect(proc.stdout.toString()).toContain(`jeo ${cmd}`);
    }
  });
});
