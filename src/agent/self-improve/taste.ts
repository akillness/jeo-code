/**
 * Taste (`taste.md`), Rejection/Decision Log, Implicit Rule Extraction & Two-Stage Editor Critic
 *
 * Implements the guide's Part 5 discernment & separation of diagnosis from generation:
 *   - `.jeo/taste.md`: Plain-text SSOT (5 loved, 5 hated, Always, Never, Criterion)
 *   - `.jeo/memory/rejections.jsonl`: Append-only approve/modify/reject log
 *   - `runTasteEditorReview`: Separated cross-lab critic returning `SHIP | REVISE | REWRITE`,
 *     exact quoted lines, and violated rules — strictly forbidden from rewriting output.
 *   - `runTwoStageTasteGate`: System-1 Jev/Qev fast pre-filter -> System-2 Cross-Lab Editor.
 *   - `extractHiddenRules`: Distills unwritten taste rules from recent 20 decisions + taste.md.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { callLlm } from "../loop";
import { tryExtractJsonObject } from "../json";
import { ensureJeoGitignore } from "../state";
import { resolveCrossLabJudgeModel, type EvalLlmCall } from "./eval";

export type DecisionKind = "approve" | "modify" | "reject";
export type DecisionSource = "api" | "cli" | "editor" | "dream";

export interface DecisionLogEntry {
  id: string;
  timestamp: string;
  decision: DecisionKind;
  source: DecisionSource;
  reason: string;
  quote?: string;
  violatedRule?: string;
  taskPreview?: string;
  runId?: string;
  skill?: string;
  dedupeKey?: string;
}

export interface TasteViolation {
  quote: string;
  rule: string;
  reason: string;
}

export type TasteVerdict = "SHIP" | "REVISE" | "REWRITE";

export interface TasteReviewResult {
  verdict: TasteVerdict;
  violations: TasteViolation[];
  summary: string;
  judgeModel: string;
  crossLab: boolean;
  stage: "jev-fast-pass" | "cross-lab-editor";
  jevScore?: number;
}

export interface ExtractedTasteRule {
  rule: string;
  category: "always" | "never" | "criterion";
  evidenceIds: string[];
  rationale: string;
}

const MAX_TASTE_PROMPT_CHARS = 4_000;

export function tasteFilePath(cwd: string): string {
  return path.join(cwd, ".jeo", "taste.md");
}

export function rejectionsLogPath(cwd: string): string {
  return path.join(cwd, ".jeo", "memory", "rejections.jsonl");
}

export function defaultTasteTemplate(): string {
  return [
    "# taste.md",
    "",
    "## 좋아하는 작업 (5)",
    "- (예시 1: 이유 한 줄)",
    "",
    "## 싫어하는 작업 (5)",
    "- (예시 1: 이유 한 줄)",
    "",
    "## 항상 (Always)",
    "- 모든 주장과 수치는 직접 확인한 파일/명령 결과에 근거한다.",
    "",
    "## 절대 (Never)",
    "- 확인하지 않은 파일 경로·심볼·테스트 결과를 추측해 쓰지 않는다.",
    "",
    "## 기준 (Criterion)",
    "- 내 이름을 걸고 존경하는 동료에게 그대로 보낼 수 있는가",
    "",
  ].join("\n");
}

export async function initTasteFile(
  cwd: string,
  opts: { overwrite?: boolean; content?: string } = {},
): Promise<{ filePath: string; created: boolean }> {
  const filePath = tasteFilePath(cwd);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await ensureJeoGitignore(cwd).catch(() => {});

  const exists = await fs.stat(filePath).then(() => true).catch(() => false);
  if (exists && !opts.overwrite) {
    return { filePath, created: false };
  }
  await fs.writeFile(filePath, opts.content ?? defaultTasteTemplate(), "utf-8");
  return { filePath, created: true };
}

export async function loadTasteFile(cwd: string): Promise<string | null> {
  try {
    const content = await fs.readFile(tasteFilePath(cwd), "utf-8");
    return content.trim() ? content : null;
  } catch {
    return null;
  }
}

export async function tastePromptSection(cwd: string): Promise<string> {
  const content = await loadTasteFile(cwd);
  if (!content) return "";
  const trimmed =
    content.length > MAX_TASTE_PROMPT_CHARS
      ? content.slice(0, MAX_TASTE_PROMPT_CHARS) + "\n...(truncated)"
      : content;
  return `<taste_criteria>\n${trimmed}\n</taste_criteria>`;
}

export async function appendTasteRule(
  cwd: string,
  category: "always" | "never" | "criterion",
  rule: string,
): Promise<{ appended: boolean; filePath: string; reason?: string }> {
  const clean = rule.trim().replace(/\s+/g, " ");
  if (!clean) return { appended: false, filePath: tasteFilePath(cwd), reason: "empty rule" };

  const { filePath } = await initTasteFile(cwd);
  const existing = await fs.readFile(filePath, "utf-8");
  if (existing.toLowerCase().includes(clean.toLowerCase())) {
    return { appended: false, filePath, reason: "duplicate" };
  }

  const headerPrefix =
    category === "always"
      ? "## 항상"
      : category === "never"
        ? "## 절대"
        : "## 기준";

  const lines = existing.replace(/\r\n/g, "\n").split("\n");
  const idx = lines.findIndex((l) => l.trim().startsWith(headerPrefix));
  const bullet = `- ${clean}`;

  if (idx >= 0) {
    let insertAt = lines.length;
    for (let i = idx + 1; i < lines.length; i++) {
      if (lines[i]!.trim().startsWith("## ")) {
        insertAt = i;
        while (insertAt > idx + 1 && lines[insertAt - 1]!.trim() === "") {
          insertAt--;
        }
        break;
      }
    }
    lines.splice(insertAt, 0, bullet);
  } else {
    lines.push("", headerPrefix, bullet);
  }

  await fs.writeFile(filePath, lines.join("\n").replace(/\n{3,}$/, "\n\n"), "utf-8");
  return { appended: true, filePath };
}

export async function loadDecisionEvents(
  cwd: string,
  limit = 50,
): Promise<DecisionLogEntry[]> {
  try {
    const raw = await fs.readFile(rejectionsLogPath(cwd), "utf-8");
    const items = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l) as DecisionLogEntry;
        } catch {
          return null;
        }
      })
      .filter((x): x is DecisionLogEntry => Boolean(x && typeof x.id === "string"));
    return limit > 0 ? items.slice(-limit) : items;
  } catch {
    return [];
  }
}

export async function recordDecisionEvent(
  cwd: string,
  entry: Omit<DecisionLogEntry, "id" | "timestamp"> & { id?: string; timestamp?: string },
): Promise<DecisionLogEntry> {
  const filePath = rejectionsLogPath(cwd);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await ensureJeoGitignore(cwd).catch(() => {});

  if (entry.dedupeKey) {
    const existing = await loadDecisionEvents(cwd, 200);
    const dup = existing.find((e) => e.dedupeKey === entry.dedupeKey);
    if (dup) return dup;
  }

  const record: DecisionLogEntry = {
    id: entry.id ?? `dec-${crypto.randomUUID().slice(0, 8)}`,
    timestamp: entry.timestamp ?? new Date().toISOString(),
    decision: entry.decision,
    source: entry.source,
    reason: entry.reason.trim() || "(no reason provided)",
    ...(entry.quote?.trim() ? { quote: entry.quote.trim().slice(0, 300) } : {}),
    ...(entry.violatedRule?.trim() ? { violatedRule: entry.violatedRule.trim() } : {}),
    ...(entry.taskPreview?.trim() ? { taskPreview: entry.taskPreview.trim().slice(0, 200) } : {}),
    ...(entry.runId ? { runId: entry.runId } : {}),
    ...(entry.skill ? { skill: entry.skill } : {}),
    ...(entry.dedupeKey ? { dedupeKey: entry.dedupeKey } : {}),
  };

  await fs.appendFile(filePath, JSON.stringify(record) + "\n", "utf-8");
  return record;
}

function normalizeTasteVerdict(raw: unknown): TasteVerdict {
  const v = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  if (v === "SHIP" || v === "출고") return "SHIP";
  if (v === "REWRITE" || v === "처음부터 다시" || v === "재작성") return "REWRITE";
  return "REVISE";
}

/**
 * Separated Editor / Critic review:
 * Reads `taste.md`, outputs verdict (`SHIP | REVISE | REWRITE`), quotes failing lines,
 * and names violated rules — strictly forbidden from rewriting the output.
 */
export async function runTasteEditorReview(opts: {
  cwd: string;
  output: string;
  task?: string;
  tasteContent?: string;
  workerModel?: string;
  judgeModel?: string;
  llmCall?: EvalLlmCall;
}): Promise<TasteReviewResult> {
  const tasteText =
    opts.tasteContent ?? (await loadTasteFile(opts.cwd)) ?? defaultTasteTemplate();
  const judge = opts.judgeModel
    ? {
        model: opts.judgeModel,
        crossLab: true,
      }
    : await resolveCrossLabJudgeModel(opts.workerModel);

  const llm: EvalLlmCall =
    opts.llmCall ??
    ((messages, callOpts) =>
      callLlm(messages, {
        model: callOpts.model,
        jsonMode: true,
        maxTokens: 1000,
        reasoningEffort: "none",
      }));

  const systemPrompt =
    "You are a separated Editor Critic. Read taste.md first and evaluate the work strictly against it.\n" +
    "Hard rules:\n" +
    "- Verdict must be ONLY one of: \"SHIP\", \"REVISE\", or \"REWRITE\".\n" +
    "- For every shortcoming, quote the exact failing line/excerpt and name which taste rule it violates.\n" +
    "- DO NOT rewrite anything. DO NOT provide replacement prose. Only diagnose what violates the standard.\n" +
    'Respond with ONLY raw JSON: {"verdict":"SHIP"|"REVISE"|"REWRITE","violations":[{"quote":"...","rule":"...","reason":"..."}],"summary":"..."}.';

  const userPrompt = [
    `[taste.md]\n${tasteText}`,
    opts.task?.trim() ? `[TASK]\n${opts.task.trim()}` : "",
    `[CANDIDATE WORK]\n${opts.output}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const raw = await llm(
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    { model: judge.model, jsonMode: true, maxTokens: 1000, reasoningEffort: "none" },
  );

  const parsed = tryExtractJsonObject<{
    verdict?: unknown;
    violations?: unknown;
    summary?: unknown;
  }>(raw);

  const violations: TasteViolation[] = Array.isArray(parsed?.violations)
    ? parsed!.violations
        .filter((v): v is Record<string, unknown> => Boolean(v && typeof v === "object"))
        .map((v) => ({
          quote: typeof v.quote === "string" ? v.quote.trim() : "",
          rule: typeof v.rule === "string" ? v.rule.trim() : "unspecified rule",
          reason: typeof v.reason === "string" ? v.reason.trim() : "",
        }))
        .filter((v) => v.quote || v.reason)
    : [];

  let verdict = normalizeTasteVerdict(parsed?.verdict);
  if (verdict === "SHIP" && violations.length > 0) {
    verdict = "REVISE";
  }

  const summary =
    typeof parsed?.summary === "string" && parsed.summary.trim()
      ? parsed.summary.trim()
      : violations.length > 0
        ? `${violations.length} taste violation(s) found.`
        : "Meets taste.md standard.";

  return {
    verdict,
    violations,
    summary,
    judgeModel: judge.model,
    crossLab: judge.crossLab,
    stage: "cross-lab-editor",
  };
}

/**
 * Two-stage cost-efficient taste gate:
 *   Stage 1 (System 1 Jev/Qev): Fast pre-filter (`noul >= 0.82` -> fast SHIP).
 *   Stage 2 (System 2 Cross-Lab Editor): Runs whenever Jev is uncertain (< 0.82) or unavailable.
 */
export async function runTwoStageTasteGate(opts: {
  cwd: string;
  output: string;
  task?: string;
  tasteContent?: string;
  workerModel?: string;
  judgeModel?: string;
  qevUrl?: string;
  fastPassThreshold?: number;
  forceLlmEditor?: boolean;
  fetchImpl?: typeof fetch;
  llmCall?: EvalLlmCall;
}): Promise<TasteReviewResult> {
  const tasteText =
    opts.tasteContent ?? (await loadTasteFile(opts.cwd)) ?? defaultTasteTemplate();
  const threshold = opts.fastPassThreshold ?? 0.82;
  let jevScore: number | undefined;

  const allowQev =
    !opts.forceLlmEditor &&
    (Boolean(opts.fetchImpl) ||
      Boolean(opts.qevUrl) ||
      (process.env.JEO_QEV_ROUTER !== "0" &&
        (process.env.NODE_ENV !== "test" || Boolean(process.env.JEO_QEV_URL?.trim()))));

  if (allowQev) {
    const endpoint =
      opts.qevUrl?.trim() ||
      process.env.JEO_QEV_URL?.trim() ||
      "http://127.0.0.1:8017/v1/systemone";
    const f = opts.fetchImpl ?? globalThis.fetch;
    try {
      const resp = await f(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          state: {
            taste: tasteText.slice(0, 1400),
            output: opts.output.slice(0, 1800),
          },
          model: "qev-0.8b-text-Q8_0",
          questions: {
            taste_pass: {
              type: "noul",
              instructions:
                "Does this candidate output strictly satisfy all taste.md rules with zero violations?",
            },
          },
        }),
        signal: AbortSignal.timeout(500),
      });
      if (resp.ok) {
        const data = (await resp.json()) as {
          answers?: { taste_pass?: { noul?: number } };
        };
        const score = data?.answers?.taste_pass?.noul;
        if (typeof score === "number" && Number.isFinite(score)) {
          jevScore = score;
          if (score >= threshold) {
            return {
              verdict: "SHIP",
              violations: [],
              summary: `Jev Stage-1 fast-pass (score=${score.toFixed(2)} >= ${threshold}).`,
              judgeModel: "qev-0.8b-text-Q8_0",
              crossLab: true,
              stage: "jev-fast-pass",
              jevScore: score,
            };
          }
        }
      }
    } catch {
      // Fail open to Stage 2 cross-lab editor
    }
  }

  const editorRes = await runTasteEditorReview({
    cwd: opts.cwd,
    output: opts.output,
    task: opts.task,
    tasteContent: tasteText,
    workerModel: opts.workerModel,
    judgeModel: opts.judgeModel,
    llmCall: opts.llmCall,
  });
  return {
    ...editorRes,
    ...(jevScore !== undefined ? { jevScore } : {}),
  };
}

/**
 * Extract unwritten implicit taste rules from `taste.md` + the last `limit` (default 20)
 * approve/modify/reject events in `.jeo/memory/rejections.jsonl`.
 */
export async function extractHiddenRules(
  cwd: string,
  opts: { limit?: number; judgeModel?: string; llmCall?: EvalLlmCall } = {},
): Promise<{ decisionsAnalyzed: number; rules: ExtractedTasteRule[] }> {
  const limit = opts.limit ?? 20;
  const [tasteText, decisions] = await Promise.all([
    loadTasteFile(cwd),
    loadDecisionEvents(cwd, limit),
  ]);

  if (decisions.length === 0) {
    return { decisionsAnalyzed: 0, rules: [] };
  }

  const llm: EvalLlmCall =
    opts.llmCall ??
    ((messages, callOpts) =>
      callLlm(messages, {
        model: callOpts.model,
        jsonMode: true,
        maxTokens: 1200,
        reasoningEffort: "none",
      }));

  const judge = opts.judgeModel
    ? { model: opts.judgeModel }
    : await resolveCrossLabJudgeModel();

  const decisionSummary = decisions
    .map(
      (d) =>
        `[${d.id}] (${d.decision.toUpperCase()} via ${d.source}) reason="${d.reason}"` +
        (d.quote ? ` quote="${d.quote}"` : "") +
        (d.violatedRule ? ` rule="${d.violatedRule}"` : ""),
    )
    .join("\n");

  const systemPrompt =
    "Analyze taste.md and the user's recent approve/modify/reject history. " +
    "Identify implicit/unwritten decision rules, citing exact evidence IDs. " +
    'Respond ONLY with JSON: {"rules":[{"rule":"...","category":"always"|"never"|"criterion","evidenceIds":["dec-..."],"rationale":"..."}]}.';

  const userPrompt = `[CURRENT taste.md]\n${tasteText ?? "(none yet)"}\n\n[RECENT ${decisions.length} DECISIONS]\n${decisionSummary}`;

  const raw = await llm(
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    { model: judge.model, jsonMode: true, maxTokens: 1200, reasoningEffort: "none" },
  );

  const parsed = tryExtractJsonObject<{ rules?: unknown }>(raw);
  const rules: ExtractedTasteRule[] = Array.isArray(parsed?.rules)
    ? parsed!.rules
        .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"))
        .map((r) => ({
          rule: typeof r.rule === "string" ? r.rule.trim() : "",
          category: (r.category === "never" || r.category === "criterion"
            ? r.category
            : "always") as ExtractedTasteRule["category"],
          evidenceIds: Array.isArray(r.evidenceIds)
            ? r.evidenceIds.filter((id): id is string => typeof id === "string")
            : [],
          rationale: typeof r.rationale === "string" ? r.rationale.trim() : "",
        }))
        .filter((r) => r.rule.length > 0)
    : [];

  return { decisionsAnalyzed: decisions.length, rules };
}
