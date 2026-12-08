/**
 * Binary PASS/FAIL Eval Suite, Cross-Lab Judge, Holdout-5, 3x Variance, Cost Gate & Karpathy Ratchet
 *
 * Implements the guide's Part 4 evaluation & autonomous improvement discipline:
 *   - Evidence-first case bundles under `.jeo/evals/<skill>/{cases,holdout}/<id>/{input.md,great.md,notes.md}`
 *   - Strictly binary PASS/FAIL grader (`grader.md`, no 1-5 Likert scales; uncertain => FAIL)
 *   - Cross-lab judge resolution (prefers a different provider than the worker model)
 *   - Immutable eval lock (`computeEvalLockHash` over cases/, holdout/, grader.md)
 *   - Multi-run variance (3x runs), cost/latency regression gate, blind A/B, and ablation probe
 *   - Single-file Karpathy ratchet mutating ONLY the target skill file, logging to `log.md`,
 *     early-stopping at 95%, and verifying generalization on strictly held-out cases.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { callLlm, type Message } from "../loop";
import { tryExtractJsonObject } from "../json";
import { readGlobalConfig, ensureJeoGitignore, type Config } from "../state";
import { resolveProvider, modelServableWithConfig } from "../../ai/model-manager";
import { rehydrateLiveModels } from "../../ai/model-cache";
import { selectAuthenticatedMidTierModels } from "../../ai/mid-tier";
import type { ProviderModelsResult } from "../../ai/model-discovery";
import type { ProviderName } from "../../ai/types";

export type EvalLlmCall = (
  messages: Message[],
  opts: { model?: string; jsonMode?: boolean; maxTokens?: number; reasoningEffort?: "none" | "max" | "low" | "medium" | "high" | "xhigh" },
) => Promise<string>;

export interface CrossLabJudgeResolution {
  model: string;
  workerProvider: ProviderName;
  judgeProvider: ProviderName;
  crossLab: boolean;
  warning?: string;
}

function resolveServableWorkerModel(
  workerModel: string | undefined,
  cfg: Config,
  liveModels?: readonly ProviderModelsResult[],
): string {
  const explicitWorker = workerModel?.trim();
  if (explicitWorker) return explicitWorker;
  const cfgDefault = cfg.defaultModel?.trim();
  const cfgDefaultServable =
    !!cfgDefault && modelServableWithConfig(resolveProvider(cfgDefault), cfgDefault, cfg);
  if (cfgDefaultServable) return cfgDefault!;
  return selectAuthenticatedMidTierModels(cfg, { liveModels })[0]?.model || cfgDefault || "";
}

/**
 * Resolve a judge model from a DIFFERENT provider lab than `workerModel` whenever
 * another provider is configured/servable, selecting a mid-tier model from each
 * provider's authenticated list rather than a hardcoded candidate table.
 */
export async function resolveCrossLabJudgeModel(
  workerModel?: string,
  config?: Config,
  opts: { liveModels?: readonly ProviderModelsResult[] } = {},
): Promise<CrossLabJudgeResolution> {
  if (!opts.liveModels && !config) {
    await rehydrateLiveModels().catch(() => null);
  }
  const cfg = config ?? (await readGlobalConfig().catch(() => ({ providers: {}, defaultModel: "" }) as Config));
  const baseWorker = resolveServableWorkerModel(workerModel, cfg, opts.liveModels);
  const workerProvider: ProviderName = baseWorker ? resolveProvider(baseWorker) : "anthropic";

  const alternate =
    selectAuthenticatedMidTierModels(cfg, {
      excludeProvider: workerProvider,
      liveModels: opts.liveModels,
      includeLocal: false,
    })[0] ??
    selectAuthenticatedMidTierModels(cfg, {
      excludeProvider: workerProvider,
      liveModels: opts.liveModels,
      includeLocal: true,
    }).find((c) => c.source === "live");

  if (alternate) {
    return {
      model: alternate.model,
      workerProvider,
      judgeProvider: alternate.provider,
      crossLab: true,
    };
  }

  return {
    model: baseWorker,
    workerProvider,
    judgeProvider: workerProvider,
    crossLab: false,
    warning: `No alternate provider configured; falling back to same-lab judge (${workerProvider}/${baseWorker || "default"}).`,
  };
}

export interface EvalCase {
  id: string;
  holdout: boolean;
  input: string;
  great: string;
  notes: string;
  dir: string;
}

export interface BinaryCriterionResult {
  question: string;
  verdict: "PASS" | "FAIL";
  reason: string;
}

export interface GraderCaseRunResult {
  caseId: string;
  runIndex: number;
  passed: boolean;
  criteria: BinaryCriterionResult[];
  output: string;
  durationMs: number;
  estimatedTokens: number;
}

export interface CaseAggregateResult {
  caseId: string;
  runs: number;
  passes: number;
  passRate: number;
  flaky: boolean;
  avgDurationMs: number;
  avgTokens: number;
  lastFailureReason?: string;
}

export interface EvalSuiteResult {
  skill: string;
  timestamp: string;
  runsPerCase: number;
  totalCases: number;
  passedCases: number;
  passRate: number;
  flakyCaseCount: number;
  avgDurationMs: number;
  avgTokens: number;
  lockHash: string;
  judge: CrossLabJudgeResolution;
  cases: CaseAggregateResult[];
  holdout?: {
    totalCases: number;
    passedCases: number;
    passRate: number;
    cases: CaseAggregateResult[];
  };
}

export interface RatchetGateOptions {
  maxCostMultiplier?: number;
  maxLatencyMultiplier?: number;
  allowEqualPassRateIfCheaper?: boolean;
}

export interface RatchetGateVerdict {
  adopt: boolean;
  reason: string;
  passRateDelta: number;
  costRatio: number;
  latencyRatio: number;
}

export function evalSkillDir(cwd: string, skill: string): string {
  return path.join(cwd, ".jeo", "evals", skill);
}

export function defaultGraderTemplate(skill: string): string {
  return [
    `# Grader: ${skill}`,
    `Answer PASS or FAIL (strict binary, NO 1-5 scales). If uncertain, answer FAIL.`,
    ``,
    `1. Are all facts, numbers, and file references directly accurate and verified?`,
    `2. Does the output follow taste.md and project constraints without unrequested fluff?`,
    `3. Does it satisfy the exact completion criteria and format requirements?`,
    `4. Could this output be shipped/sent as-is without manual patching?`,
    ``,
  ].join("\n");
}

export async function initEvalSuite(
  cwd: string,
  skill: string,
  opts: { questions?: string[]; overwriteGrader?: boolean } = {},
): Promise<{ dir: string; graderPath: string }> {
  const dir = evalSkillDir(cwd, skill);
  await fs.mkdir(path.join(dir, "cases"), { recursive: true });
  await fs.mkdir(path.join(dir, "holdout"), { recursive: true });
  await fs.mkdir(path.join(dir, "results"), { recursive: true });
  await ensureJeoGitignore(cwd).catch(() => {});

  const graderPath = path.join(dir, "grader.md");
  const exists = await fs.stat(graderPath).then(() => true).catch(() => false);
  if (!exists || opts.overwriteGrader) {
    const content =
      opts.questions && opts.questions.length > 0
        ? [
            `# Grader: ${skill}`,
            `Answer PASS or FAIL (strict binary, NO 1-5 scales). If uncertain, answer FAIL.`,
            ``,
            ...opts.questions.slice(0, 6).map((q, i) => `${i + 1}. ${q.trim()}`),
            ``,
          ].join("\n")
        : defaultGraderTemplate(skill);
    await fs.writeFile(graderPath, content, "utf-8");
  }
  return { dir, graderPath };
}

export async function addEvalCase(
  cwd: string,
  skill: string,
  opts: {
    caseId: string;
    input: string;
    great: string;
    notes?: string;
    holdout?: boolean;
  },
): Promise<{ dir: string }> {
  await initEvalSuite(cwd, skill);
  const bucket = opts.holdout ? "holdout" : "cases";
  const caseDir = path.join(evalSkillDir(cwd, skill), bucket, opts.caseId);
  await fs.mkdir(caseDir, { recursive: true });
  await fs.writeFile(path.join(caseDir, "input.md"), opts.input, "utf-8");
  await fs.writeFile(path.join(caseDir, "great.md"), opts.great, "utf-8");
  await fs.writeFile(path.join(caseDir, "notes.md"), opts.notes ?? "", "utf-8");
  return { dir: caseDir };
}

async function loadCasesInDir(baseDir: string, holdout: boolean): Promise<EvalCase[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(baseDir);
  } catch {
    return [];
  }
  const cases: EvalCase[] = [];
  for (const id of entries.sort()) {
    const dir = path.join(baseDir, id);
    const st = await fs.stat(dir).catch(() => null);
    if (!st?.isDirectory()) continue;
    const [input, great, notes] = await Promise.all([
      fs.readFile(path.join(dir, "input.md"), "utf-8").catch(() => ""),
      fs.readFile(path.join(dir, "great.md"), "utf-8").catch(() => ""),
      fs.readFile(path.join(dir, "notes.md"), "utf-8").catch(() => ""),
    ]);
    if (!input.trim()) continue;
    cases.push({ id, holdout, input, great, notes, dir });
  }
  return cases;
}

export async function loadEvalSuite(
  cwd: string,
  skill: string,
): Promise<{
  graderText: string;
  questions: string[];
  cases: EvalCase[];
  holdout: EvalCase[];
}> {
  const dir = evalSkillDir(cwd, skill);
  const graderText = await fs
    .readFile(path.join(dir, "grader.md"), "utf-8")
    .catch(() => defaultGraderTemplate(skill));

  const questions = graderText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^\d+\.\s+/.test(l))
    .map((l) => l.replace(/^\d+\.\s+/, "").trim())
    .slice(0, 6);

  const [cases, holdout] = await Promise.all([
    loadCasesInDir(path.join(dir, "cases"), false),
    loadCasesInDir(path.join(dir, "holdout"), true),
  ]);

  return {
    graderText,
    questions: questions.length > 0 ? questions : ["Does the output satisfy the request accurately?"],
    cases,
    holdout,
  };
}

/**
 * Compute an immutable SHA-256 hash across `grader.md`, `cases/`, and `holdout/`.
 * Any mutation to test data or grader during a ratchet step triggers an immediate revert.
 */
export async function computeEvalLockHash(cwd: string, skill: string): Promise<string> {
  const dir = evalSkillDir(cwd, skill);
  const hash = crypto.createHash("sha256");

  const grader = await fs.readFile(path.join(dir, "grader.md"), "utf-8").catch(() => "");
  hash.update("grader.md\0" + grader + "\0");

  for (const bucket of ["cases", "holdout"] as const) {
    const items = await loadCasesInDir(path.join(dir, bucket), bucket === "holdout");
    for (const c of items) {
      hash.update(`${bucket}/${c.id}\0${c.input}\0${c.great}\0${c.notes}\0`);
    }
  }
  return hash.digest("hex");
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export async function gradeCaseBinary(opts: {
  evalCase: EvalCase;
  output: string;
  questions: string[];
  judgeModel?: string;
  llmCall?: EvalLlmCall;
}): Promise<{ passed: boolean; criteria: BinaryCriterionResult[]; judgeTokens: number }> {
  const llm: EvalLlmCall =
    opts.llmCall ??
    ((messages, callOpts) =>
      callLlm(messages, {
        model: callOpts.model,
        jsonMode: callOpts.jsonMode ?? true,
        maxTokens: callOpts.maxTokens ?? 900,
        reasoningEffort: callOpts.reasoningEffort ?? "none",
      }));

  const qList = opts.questions.map((q, i) => `${i + 1}. ${q}`).join("\n");
  const systemPrompt =
    "You are an independent strict binary eval grader. " +
    "For EACH numbered question, answer ONLY \"PASS\" or \"FAIL\" with a one-sentence reason. " +
    "Never use 1-5 numeric scores. If uncertain or evidence is missing, you MUST answer \"FAIL\". " +
    'Respond with ONLY raw JSON: {"results":[{"index":1,"verdict":"PASS"|"FAIL","reason":"..."}]}.';

  const userPrompt = [
    `[INPUT]\n${opts.evalCase.input}`,
    opts.evalCase.great.trim() ? `[REFERENCE GREAT EXAMPLE]\n${opts.evalCase.great}` : "",
    opts.evalCase.notes.trim() ? `[WHY GREAT / FAILURE NOTES]\n${opts.evalCase.notes}` : "",
    `[CANDIDATE OUTPUT]\n${opts.output}`,
    `[QUESTIONS]\n${qList}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const judgeTokens = estimateTokens(systemPrompt + userPrompt);
  try {
    const raw = await llm(
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      { model: opts.judgeModel, jsonMode: true, maxTokens: 900, reasoningEffort: "none" },
    );
    const parsed = tryExtractJsonObject<{ results?: unknown }>(raw);
    const rows = Array.isArray(parsed?.results) ? parsed.results : [];

    const criteria: BinaryCriterionResult[] = opts.questions.map((question, idx) => {
      const match = rows.find((r) => {
        if (!r || typeof r !== "object") return false;
        const rec = r as { index?: unknown; question?: unknown };
        if (typeof rec.index === "number") return rec.index === idx + 1;
        if (typeof rec.question === "string") return rec.question.trim() === question.trim();
        return false;
      }) as { verdict?: unknown; reason?: unknown } | undefined;

      const rawVerdict = typeof match?.verdict === "string" ? match.verdict.trim().toUpperCase() : "";
      const verdict: "PASS" | "FAIL" = rawVerdict === "PASS" ? "PASS" : "FAIL";
      const reason =
        typeof match?.reason === "string" && match.reason.trim()
          ? match.reason.trim()
          : verdict === "FAIL"
            ? "Uncertain or missing grader verdict (fail-closed)."
            : "Satisfied.";
      return { question, verdict, reason };
    });

    const passed = criteria.length > 0 && criteria.every((c) => c.verdict === "PASS");
    return { passed, criteria, judgeTokens: judgeTokens + estimateTokens(raw) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      passed: false,
      criteria: opts.questions.map((question) => ({
        question,
        verdict: "FAIL",
        reason: `Grader error (fail-closed): ${msg}`,
      })),
      judgeTokens,
    };
  }
}

export async function runBlindABComparison(opts: {
  input: string;
  outputA: string;
  outputB: string;
  tasteOrRubric?: string;
  judgeModel?: string;
  llmCall?: EvalLlmCall;
  seed?: number;
}): Promise<{ winner: "A" | "B" | "TIE"; presentedOrder: ["A" | "B", "A" | "B"]; reason: string }> {
  const llm: EvalLlmCall =
    opts.llmCall ??
    ((messages, callOpts) =>
      callLlm(messages, {
        model: callOpts.model,
        jsonMode: callOpts.jsonMode ?? true,
        maxTokens: callOpts.maxTokens ?? 500,
        reasoningEffort: "none",
      }));

  const flip = typeof opts.seed === "number" ? opts.seed % 2 === 1 : Math.random() >= 0.5;
  const presentedOrder: ["A" | "B", "A" | "B"] = flip ? ["B", "A"] : ["A", "B"];
  const firstText = flip ? opts.outputB : opts.outputA;
  const secondText = flip ? opts.outputA : opts.outputB;

  const systemPrompt =
    "You are performing a strict blind A/B comparison. Do NOT infer which option is older or newer. " +
    'Respond ONLY with JSON: {"choice":"OPTION_1"|"OPTION_2"|"TIE","reason":"one sentence"}.';
  const userPrompt = [
    `[TASK INPUT]\n${opts.input}`,
    opts.tasteOrRubric?.trim() ? `[CRITERIA]\n${opts.tasteOrRubric.trim()}` : "",
    `[OPTION_1]\n${firstText}`,
    `[OPTION_2]\n${secondText}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const raw = await llm(
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    { model: opts.judgeModel, jsonMode: true, maxTokens: 500, reasoningEffort: "none" },
  );
  const parsed = tryExtractJsonObject<{ choice?: unknown; reason?: unknown }>(raw);
  const choice = typeof parsed?.choice === "string" ? parsed.choice.trim().toUpperCase() : "TIE";
  const reason = typeof parsed?.reason === "string" ? parsed.reason.trim() : "No reason returned.";

  let winner: "A" | "B" | "TIE" = "TIE";
  if (choice === "OPTION_1") winner = presentedOrder[0];
  else if (choice === "OPTION_2") winner = presentedOrder[1];

  return { winner, presentedOrder, reason };
}

export async function runEvalSuite(
  cwd: string,
  skill: string,
  opts: {
    runsPerCase?: number;
    includeHoldout?: boolean;
    workerModel?: string;
    judgeModel?: string;
    skillText?: string;
    executeCase?: (evalCase: EvalCase, skillText: string, runIndex: number) => Promise<{ output: string; tokens?: number; durationMs?: number }>;
    llmCall?: EvalLlmCall;
    persist?: boolean;
  } = {},
): Promise<EvalSuiteResult> {
  const runsPerCase = Math.max(1, Math.min(5, opts.runsPerCase ?? 3));
  const suite = await loadEvalSuite(cwd, skill);
  const lockHash = await computeEvalLockHash(cwd, skill);
  let effectiveWorker = opts.workerModel?.trim();
  if (!effectiveWorker) {
    await rehydrateLiveModels().catch(() => null);
    const cfg = await readGlobalConfig().catch(() => null);
    effectiveWorker = cfg ? resolveServableWorkerModel(undefined, cfg) : "";
  }

  let judge: CrossLabJudgeResolution;
  if (opts.judgeModel) {
    const wp: ProviderName = effectiveWorker ? resolveProvider(effectiveWorker) : "anthropic";
    const jp = resolveProvider(opts.judgeModel);
    judge = {
      model: opts.judgeModel,
      workerProvider: wp,
      judgeProvider: jp,
      crossLab: wp !== jp,
    };
  } else {
    judge = await resolveCrossLabJudgeModel(effectiveWorker || undefined);
  }

  const skillText =
    opts.skillText ??
    (await fs.readFile(path.join(cwd, ".jeo", "skills", `${skill}.md`), "utf-8").catch(() => ""));

  const defaultExecute = async (evalCase: EvalCase): Promise<{ output: string; tokens?: number; durationMs?: number }> => {
    const started = Date.now();
    const llm: EvalLlmCall =
      opts.llmCall ??
      ((messages, callOpts) =>
        callLlm(messages, {
          model: callOpts.model,
          jsonMode: false,
          maxTokens: 1600,
        }));
    const sys = skillText.trim()
      ? `Follow these skill instructions strictly:\n\n${skillText}`
      : `Execute the requested task accurately.`;
    const out = await llm(
      [
        { role: "system", content: sys },
        { role: "user", content: evalCase.input },
      ],
      { model: effectiveWorker || opts.workerModel },
    );
    return {
      output: out,
      tokens: estimateTokens(sys + evalCase.input + out),
      durationMs: Math.max(1, Date.now() - started),
    };
  };

  const runner = opts.executeCase ?? defaultExecute;

  const evaluateBucket = async (bucketCases: EvalCase[]): Promise<CaseAggregateResult[]> => {
    const agg: CaseAggregateResult[] = [];
    for (const c of bucketCases) {
      let passes = 0;
      let totalDuration = 0;
      let totalTokens = 0;
      let lastFailureReason: string | undefined;

      for (let r = 0; r < runsPerCase; r++) {
        const t0 = Date.now();
        const execRes = await runner(c, skillText, r);
        const dur = execRes.durationMs ?? Math.max(1, Date.now() - t0);
        const grade = await gradeCaseBinary({
          evalCase: c,
          output: execRes.output,
          questions: suite.questions,
          judgeModel: judge.model,
          llmCall: opts.llmCall,
        });
        totalDuration += dur;
        totalTokens += execRes.tokens ?? estimateTokens(execRes.output) + grade.judgeTokens;
        if (grade.passed) {
          passes++;
        } else {
          const failed = grade.criteria.find((cr) => cr.verdict === "FAIL");
          if (failed) lastFailureReason = `${failed.question}: ${failed.reason}`;
        }
      }

      const passRate = passes / runsPerCase;
      agg.push({
        caseId: c.id,
        runs: runsPerCase,
        passes,
        passRate,
        flaky: passes > 0 && passes < runsPerCase,
        avgDurationMs: Math.round(totalDuration / runsPerCase),
        avgTokens: Math.round(totalTokens / runsPerCase),
        ...(lastFailureReason ? { lastFailureReason } : {}),
      });
    }
    return agg;
  };

  const caseResults = await evaluateBucket(suite.cases);
  const totalCases = caseResults.length;
  const passedCases = caseResults.filter((c) => c.passRate === 1).length;
  const avgPassRate =
    totalCases > 0 ? caseResults.reduce((s, c) => s + c.passRate, 0) / totalCases : 0;
  const flakyCaseCount = caseResults.filter((c) => c.flaky).length;
  const avgDurationMs =
    totalCases > 0 ? Math.round(caseResults.reduce((s, c) => s + c.avgDurationMs, 0) / totalCases) : 0;
  const avgTokens =
    totalCases > 0 ? Math.round(caseResults.reduce((s, c) => s + c.avgTokens, 0) / totalCases) : 0;

  let holdoutSummary: EvalSuiteResult["holdout"];
  if (opts.includeHoldout && suite.holdout.length > 0) {
    const hResults = await evaluateBucket(suite.holdout);
    const hTotal = hResults.length;
    const hPassed = hResults.filter((c) => c.passRate === 1).length;
    const hRate = hTotal > 0 ? hResults.reduce((s, c) => s + c.passRate, 0) / hTotal : 0;
    holdoutSummary = {
      totalCases: hTotal,
      passedCases: hPassed,
      passRate: hRate,
      cases: hResults,
    };
  }

  const result: EvalSuiteResult = {
    skill,
    timestamp: new Date().toISOString(),
    runsPerCase,
    totalCases,
    passedCases,
    passRate: avgPassRate,
    flakyCaseCount,
    avgDurationMs,
    avgTokens,
    lockHash,
    judge,
    cases: caseResults,
    ...(holdoutSummary ? { holdout: holdoutSummary } : {}),
  };

  if (opts.persist !== false) {
    const resDir = path.join(evalSkillDir(cwd, skill), "results");
    await fs.mkdir(resDir, { recursive: true });
    const stamp = result.timestamp.slice(0, 10);
    const id = crypto.randomUUID().slice(0, 6);
    await fs.writeFile(
      path.join(resDir, `${stamp}-${id}.json`),
      JSON.stringify(result, null, 2) + "\n",
      "utf-8",
    );
    const worst = caseResults.filter((c) => c.passRate < 1).slice(0, 3);
    const md = [
      `# Eval Result: ${skill} (${result.timestamp})`,
      `- Pass rate: ${(result.passRate * 100).toFixed(1)}% (${passedCases}/${totalCases} unanimous across ${runsPerCase}x runs)`,
      `- Judge: ${judge.judgeProvider}/${judge.model} (crossLab=${judge.crossLab})`,
      `- Avg tokens: ${avgTokens} | Avg latency: ${avgDurationMs}ms | Flaky cases: ${flakyCaseCount}`,
      holdoutSummary
        ? `- Holdout pass rate: ${(holdoutSummary.passRate * 100).toFixed(1)}% (${holdoutSummary.passedCases}/${holdoutSummary.totalCases})`
        : "",
      "",
      "## Worst Failing Cases",
      ...(worst.length > 0
        ? worst.map((w) => `- **${w.caseId}** (${(w.passRate * 100).toFixed(0)}%): ${w.lastFailureReason ?? "failed"}`)
        : ["- None."]),
      "",
    ]
      .filter((l) => l !== "")
      .join("\n");
    await fs.writeFile(path.join(resDir, `${stamp}-${id}.md`), md, "utf-8");
  }

  return result;
}

/**
 * Pure ratchet acceptance gate combining pass-rate improvement with cost & latency guardrails.
 */
export function evaluateRatchetGate(
  base: Pick<EvalSuiteResult, "passRate" | "avgTokens" | "avgDurationMs" | "lockHash">,
  candidate: Pick<EvalSuiteResult, "passRate" | "avgTokens" | "avgDurationMs" | "lockHash">,
  opts: RatchetGateOptions = {},
): RatchetGateVerdict {
  const maxCost = opts.maxCostMultiplier ?? 1.5;
  const maxLatency = opts.maxLatencyMultiplier ?? 2.0;
  const passRateDelta = candidate.passRate - base.passRate;
  const costRatio = candidate.avgTokens / Math.max(base.avgTokens, 1);
  const latencyRatio = candidate.avgDurationMs / Math.max(base.avgDurationMs, 1);

  if (candidate.lockHash !== base.lockHash) {
    return {
      adopt: false,
      reason: "Immutable eval lock hash changed (cases/holdout/grader were modified).",
      passRateDelta,
      costRatio,
      latencyRatio,
    };
  }
  if (costRatio > maxCost) {
    return {
      adopt: false,
      reason: `Token cost ratio ${costRatio.toFixed(2)}x exceeds ceiling ${maxCost.toFixed(2)}x for delta ${(passRateDelta * 100).toFixed(1)}%.`,
      passRateDelta,
      costRatio,
      latencyRatio,
    };
  }
  if (latencyRatio > maxLatency) {
    return {
      adopt: false,
      reason: `Latency ratio ${latencyRatio.toFixed(2)}x exceeds ceiling ${maxLatency.toFixed(2)}x.`,
      passRateDelta,
      costRatio,
      latencyRatio,
    };
  }
  if (passRateDelta > 1e-6) {
    return {
      adopt: true,
      reason: `Pass rate improved by +${(passRateDelta * 100).toFixed(1)}% within cost (${costRatio.toFixed(2)}x) and latency (${latencyRatio.toFixed(2)}x) bounds.`,
      passRateDelta,
      costRatio,
      latencyRatio,
    };
  }
  if (opts.allowEqualPassRateIfCheaper && Math.abs(passRateDelta) <= 1e-6 && costRatio < 0.85) {
    return {
      adopt: true,
      reason: `Equal pass rate at significantly lower token cost (${costRatio.toFixed(2)}x).`,
      passRateDelta,
      costRatio,
      latencyRatio,
    };
  }
  return {
    adopt: false,
    reason: `Pass rate did not improve (delta ${(passRateDelta * 100).toFixed(1)}%).`,
    passRateDelta,
    costRatio,
    latencyRatio,
  };
}

export interface RatchetIterationLog {
  round: number;
  kept: boolean;
  basePassRate: number;
  candidatePassRate: number;
  reason: string;
  summary: string;
}

export interface SkillRatchetResult {
  skill: string;
  skillPath: string;
  roundsRun: number;
  initialPassRate: number;
  finalPassRate: number;
  holdoutPassRate: number | null;
  overfittingGap: number | null;
  earlyStopped: boolean;
  logPath: string;
  history: RatchetIterationLog[];
}

/**
 * Karpathy-style single-file autonomous improvement loop:
 * Locks `cases/`, `holdout/`, and `grader.md`; mutates ONLY `skillPath` (up to `maxIterations`,
 * early-stopping at `targetPassRate`), keeping only edits that pass `evaluateRatchetGate`,
 * then evaluates strictly held-out cases once at the end.
 */
export async function runSkillEvalRatchet(
  cwd: string,
  skill: string,
  opts: {
    skillPath?: string;
    maxIterations?: number;
    targetPassRate?: number;
    runsPerCase?: number;
    maxCostMultiplier?: number;
    workerModel?: string;
    judgeModel?: string;
    executeCase?: (evalCase: EvalCase, skillText: string, runIndex: number) => Promise<{ output: string; tokens?: number; durationMs?: number }>;
    proposeEdit?: (args: {
      round: number;
      currentSkillText: string;
      failingCases: CaseAggregateResult[];
    }) => Promise<{ updatedSkillText: string; summary: string }>;
    llmCall?: EvalLlmCall;
  } = {},
): Promise<SkillRatchetResult> {
  const skillPath = opts.skillPath ?? path.join(cwd, ".jeo", "skills", `${skill}.md`);
  const maxIterations = Math.max(1, Math.min(20, opts.maxIterations ?? 20));
  const targetPassRate = opts.targetPassRate ?? 0.95;
  const runsPerCase = opts.runsPerCase ?? 1;

  let currentSkillText = await fs.readFile(skillPath, "utf-8").catch(() => `# ${skill}\n`);
  const baselineLock = await computeEvalLockHash(cwd, skill);

  let currentResult = await runEvalSuite(cwd, skill, {
    runsPerCase,
    includeHoldout: false,
    workerModel: opts.workerModel,
    judgeModel: opts.judgeModel,
    skillText: currentSkillText,
    executeCase: opts.executeCase,
    llmCall: opts.llmCall,
    persist: false,
  });

  const initialPassRate = currentResult.passRate;
  const history: RatchetIterationLog[] = [];
  let earlyStopped = currentResult.passRate >= targetPassRate;

  const defaultProposeEdit = async (args: {
    round: number;
    currentSkillText: string;
    failingCases: CaseAggregateResult[];
  }): Promise<{ updatedSkillText: string; summary: string }> => {
    const llm: EvalLlmCall =
      opts.llmCall ??
      ((messages, callOpts) => callLlm(messages, { model: callOpts.model, jsonMode: true, maxTokens: 1800 }));
    const topFail = args.failingCases
      .slice(0, 3)
      .map((f) => `- ${f.caseId}: ${f.lastFailureReason ?? "failed"}`)
      .join("\n");
    const raw = await llm(
      [
        {
          role: "system",
          content:
            "You improve a single SKILL.md document with ONE small surgical change to fix the top recurring failure. " +
            'Respond ONLY with JSON: {"summary":"one line description","updatedSkillText":"full updated markdown"}.',
        },
        {
          role: "user",
          content: `Current SKILL.md:\n${args.currentSkillText}\n\nFailing cases:\n${topFail}`,
        },
      ],
      { model: opts.workerModel, jsonMode: true },
    );
    const parsed = tryExtractJsonObject<{ summary?: string; updatedSkillText?: string }>(raw);
    return {
      updatedSkillText: typeof parsed?.updatedSkillText === "string" && parsed.updatedSkillText.trim()
        ? parsed.updatedSkillText
        : args.currentSkillText,
      summary: typeof parsed?.summary === "string" ? parsed.summary : `Round ${args.round} edit`,
    };
  };

  const proposer = opts.proposeEdit ?? defaultProposeEdit;
  const logPath = path.join(evalSkillDir(cwd, skill), "log.md");
  await fs.mkdir(path.dirname(logPath), { recursive: true });

  for (let round = 1; round <= maxIterations && !earlyStopped; round++) {
    const failingCases = currentResult.cases.filter((c) => c.passRate < 1);
    if (failingCases.length === 0) {
      earlyStopped = true;
      break;
    }

    const proposal = await proposer({ round, currentSkillText, failingCases });
    if (proposal.updatedSkillText === currentSkillText) {
      history.push({
        round,
        kept: false,
        basePassRate: currentResult.passRate,
        candidatePassRate: currentResult.passRate,
        reason: "No-op proposal",
        summary: proposal.summary,
      });
      await fs.appendFile(
        logPath,
        `- Round ${round} [REVERT] (${(currentResult.passRate * 100).toFixed(1)}%): ${proposal.summary} — No-op proposal\n`,
        "utf-8",
      );
      continue;
    }

    // Write candidate skill temporarily, verify lock hash wasn't touched, evaluate
    await fs.mkdir(path.dirname(skillPath), { recursive: true });
    await fs.writeFile(skillPath, proposal.updatedSkillText, "utf-8");

    const afterLock = await computeEvalLockHash(cwd, skill);
    if (afterLock !== baselineLock) {
      await fs.writeFile(skillPath, currentSkillText, "utf-8");
      throw new Error("Eval lock tampered during ratchet iteration; reverted skill.");
    }

    const candResult = await runEvalSuite(cwd, skill, {
      runsPerCase,
      includeHoldout: false,
      workerModel: opts.workerModel,
      judgeModel: opts.judgeModel,
      skillText: proposal.updatedSkillText,
      executeCase: opts.executeCase,
      llmCall: opts.llmCall,
      persist: false,
    });

    const gate = evaluateRatchetGate(currentResult, candResult, {
      maxCostMultiplier: opts.maxCostMultiplier,
    });

    const prevPassRate = currentResult.passRate;
    if (gate.adopt) {
      currentSkillText = proposal.updatedSkillText;
      currentResult = candResult;
    } else {
      await fs.writeFile(skillPath, currentSkillText, "utf-8");
    }

    history.push({
      round,
      kept: gate.adopt,
      basePassRate: prevPassRate,
      candidatePassRate: candResult.passRate,
      reason: gate.reason,
      summary: proposal.summary,
    });
    await fs.appendFile(
      logPath,
      `- Round ${round} [${gate.adopt ? "KEEP" : "REVERT"}] (${(candResult.passRate * 100).toFixed(1)}%): ${proposal.summary} — ${gate.reason}\n`,
      "utf-8",
    );

    if (currentResult.passRate >= targetPassRate) {
      earlyStopped = true;
      break;
    }
  }

  // Final single evaluation on strictly held-out cases
  const finalEval = await runEvalSuite(cwd, skill, {
    runsPerCase: 1,
    includeHoldout: true,
    workerModel: opts.workerModel,
    judgeModel: opts.judgeModel,
    skillText: currentSkillText,
    executeCase: opts.executeCase,
    llmCall: opts.llmCall,
    persist: true,
  });

  const holdoutPassRate = finalEval.holdout ? finalEval.holdout.passRate : null;
  const overfittingGap = holdoutPassRate !== null ? currentResult.passRate - holdoutPassRate : null;

  return {
    skill,
    skillPath,
    roundsRun: history.length,
    initialPassRate,
    finalPassRate: currentResult.passRate,
    holdoutPassRate,
    overfittingGap,
    earlyStopped,
    logPath,
    history,
  };
}

export interface RuleAblationFinding {
  removedLine: string;
  passRateWithoutRule: number;
  delta: number;
  deadWeight: boolean;
}

/**
 * Ablation probe: removes one bullet rule at a time from a skill/rules file and flags
 * dead-weight rules whose removal causes zero pass-rate regression.
 */
export async function runRuleAblation(
  cwd: string,
  skill: string,
  skillText: string,
  opts: {
    workerModel?: string;
    judgeModel?: string;
    executeCase?: (evalCase: EvalCase, skillText: string, runIndex: number) => Promise<{ output: string; tokens?: number; durationMs?: number }>;
    llmCall?: EvalLlmCall;
  } = {},
): Promise<{ basePassRate: number; findings: RuleAblationFinding[] }> {
  const base = await runEvalSuite(cwd, skill, {
    runsPerCase: 1,
    includeHoldout: false,
    workerModel: opts.workerModel,
    judgeModel: opts.judgeModel,
    skillText,
    executeCase: opts.executeCase,
    llmCall: opts.llmCall,
    persist: false,
  });

  const lines = skillText.split(/\r?\n/);
  const bulletIndices = lines
    .map((line, idx) => ({ line: line.trim(), idx }))
    .filter((x) => /^[-*]\s+.{6,}/.test(x.line));

  const findings: RuleAblationFinding[] = [];
  for (const b of bulletIndices) {
    const ablated = lines.filter((_, idx) => idx !== b.idx).join("\n");
    const res = await runEvalSuite(cwd, skill, {
      runsPerCase: 1,
      includeHoldout: false,
      workerModel: opts.workerModel,
      judgeModel: opts.judgeModel,
      skillText: ablated,
      executeCase: opts.executeCase,
      llmCall: opts.llmCall,
      persist: false,
    });
    const delta = res.passRate - base.passRate;
    findings.push({
      removedLine: b.line,
      passRateWithoutRule: res.passRate,
      delta,
      deadWeight: delta >= 0,
    });
  }

  return { basePassRate: base.passRate, findings };
}
