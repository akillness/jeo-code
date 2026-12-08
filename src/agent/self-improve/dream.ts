/**
 * Nightly Dreaming, Proposal Queue, Progressive Trust Promotion & Memory Health Audit
 *
 * Implements the guide's Part 7 compounding loop & safety progression:
 *   - Aggregates execution traces, decision/rejection logs, recurring briefs,
 *     eval failures, and stale/oversized OKF concepts.
 *   - Writes human-reviewable proposals into `.jeo/proposed/YYYY-MM-DD.{md,json}`
 *     WITHOUT touching live taste/skill/memory files by default.
 *   - Progressive trust (`trust-state.json`): starts every category in `"draft"` mode;
 *     after 10 consecutive unedited approvals, promotes that trustKey to `"auto"` so
 *     `runDreamReview(..., { autoApplyTrusted: true })` applies trusted updates
 *     automatically while holding unpromoted categories as `"pending"`.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { loadRecentTraces, summarizeTraces } from "../dev/trace-collector";
import { loadConcepts, lintMemoryBundle, isConceptStale, recordFailedAttempt } from "../memory";
import type { GraphLintReport } from "../memory-graph";
import { appendSkillLesson, matchLessonToSkill, skillFilePath } from "../skill-lessons";
import { ensureJeoGitignore } from "../state";
import { detectRecurringBriefs } from "./brief";
import { type EvalLlmCall } from "./eval";
import {
  appendTasteRule,
  extractHiddenRules,
  loadDecisionEvents,
  recordDecisionEvent,
} from "./taste";

export type ProposalCategory =
  | "memory_update"
  | "memory_prune"
  | "skill_lesson"
  | "skill_draft"
  | "taste_rule";

export type ProposalOperation =
  | "append_taste_rule"
  | "append_skill_lesson"
  | "create_skill_draft"
  | "record_memory"
  | "flag_stale_memory";

export type ProposalStatus = "pending" | "approved" | "rejected" | "auto_applied";

export interface ProposalItem {
  id: string;
  date: string;
  category: ProposalCategory;
  trustKey: string;
  targetPath: string;
  title: string;
  rationale: string;
  evidence: string[];
  operation: ProposalOperation;
  payload: Record<string, unknown>;
  status: ProposalStatus;
  createdAt: string;
  decidedAt?: string;
  decisionNote?: string;
}

export interface TrustEntry {
  key: string;
  mode: "draft" | "auto";
  consecutiveUneditedApprovals: number;
  totalApprovals: number;
  totalRejections: number;
  promotedAt?: string;
  lastUpdatedAt: string;
}

export type TrustStateMap = Record<string, TrustEntry>;

export interface DreamReport {
  date: string;
  generatedAt: string;
  cwd: string;
  signals: {
    tracesCount: number;
    decisionsCount: number;
    recurringBriefsCount: number;
    staleConceptsCount: number;
    oversizedConceptsCount: number;
    failingEvalCasesCount: number;
  };
  proposals: ProposalItem[];
}

export interface DreamRunResult {
  report: DreamReport;
  jsonPath: string;
  markdownPath: string;
  autoAppliedCount: number;
  pendingCount: number;
}

export interface MemoryHealthAudit {
  totalConcepts: number;
  stale: Array<{ relPath: string; title: string; reason: string }>;
  oversized: Array<{ relPath: string; title: string; chars: number }>;
  lint: GraphLintReport;
}

export interface DecideProposalResult {
  proposal: ProposalItem;
  applied: boolean;
  trustEntry: TrustEntry;
  promotedToAuto: boolean;
  reportPath: string;
}

export const TRUST_PROMOTION_THRESHOLD = 10;

export function proposedDir(cwd: string): string {
  return path.join(cwd, ".jeo", "proposed");
}

export function trustStatePath(cwd: string): string {
  return path.join(proposedDir(cwd), "trust-state.json");
}

export async function loadTrustState(cwd: string): Promise<TrustStateMap> {
  try {
    const raw = await fs.readFile(trustStatePath(cwd), "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as TrustStateMap)
      : {};
  } catch {
    return {};
  }
}

async function saveTrustState(cwd: string, state: TrustStateMap): Promise<void> {
  const filePath = trustStatePath(cwd);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await ensureJeoGitignore(cwd).catch(() => {});
  await fs.writeFile(filePath, JSON.stringify(state, null, 2) + "\n", "utf-8");
}

async function readLastVerifiedFromConceptFile(
  cwd: string,
  relPath: string,
): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(path.join(cwd, ".jeo", "memory", relPath), "utf-8");
    const m = raw.match(/^last_verified:\s*(.+)$/m);
    if (!m) return undefined;
    return m[1]!.trim().replace(/^['"]|['"]$/g, "");
  } catch {
    return undefined;
  }
}

/**
 * Audit `.jeo/memory/` health using `lintMemoryBundle`, `isConceptStale`, and the 1-page (~3000 chars) rule.
 */
export async function auditMemoryHealth(
  cwd: string,
  opts: { staleDays?: number; maxConceptChars?: number } = {},
): Promise<MemoryHealthAudit> {
  const staleDays = opts.staleDays ?? 30;
  const maxChars = opts.maxConceptChars ?? 3000;
  const [concepts, lint] = await Promise.all([
    loadConcepts(cwd).catch(() => []),
    lintMemoryBundle(cwd).catch(() => ({
      orphans: [],
      brokenLinks: [],
      duplicates: [],
    })),
  ]);

  const stale: MemoryHealthAudit["stale"] = [];
  const oversized: MemoryHealthAudit["oversized"] = [];

  for (const c of concepts) {
    const lastVerified = await readLastVerifiedFromConceptFile(cwd, c.relPath);
    if (isConceptStale({ confidence: c.confidence, last_verified: lastVerified }, { staleDays })) {
      stale.push({
        relPath: c.relPath,
        title: c.title,
        reason: lastVerified
          ? `last_verified (${lastVerified}) older than ${staleDays} days`
          : "never verified (missing last_verified)",
      });
    }
    if (c.body.length > maxChars) {
      oversized.push({
        relPath: c.relPath,
        title: c.title,
        chars: c.body.length,
      });
    }
  }

  return {
    totalConcepts: concepts.length,
    stale,
    oversized,
    lint,
  };
}

async function loadRecentEvalFailures(
  cwd: string,
): Promise<Array<{ skill: string; caseId: string; reason: string }>> {
  const evalsRoot = path.join(cwd, ".jeo", "evals");
  let skills: string[];
  try {
    skills = await fs.readdir(evalsRoot);
  } catch {
    return [];
  }

  const out: Array<{ skill: string; caseId: string; reason: string }> = [];
  for (const skill of skills.sort()) {
    const resDir = path.join(evalsRoot, skill, "results");
    let files: string[];
    try {
      files = (await fs.readdir(resDir)).filter((f) => f.endsWith(".json")).sort();
    } catch {
      continue;
    }
    if (files.length === 0) continue;
    const latest = files[files.length - 1]!;
    try {
      const raw = await fs.readFile(path.join(resDir, latest), "utf-8");
      const parsed = JSON.parse(raw) as {
        cases?: Array<{ caseId: string; passRate: number; lastFailureReason?: string }>;
      };
      for (const c of parsed.cases ?? []) {
        if (c.passRate < 1) {
          out.push({
            skill,
            caseId: c.caseId,
            reason: c.lastFailureReason ?? "Eval case failed",
          });
        }
      }
    } catch {
      // skip malformed result
    }
  }
  return out;
}

export async function loadProposals(
  cwd: string,
  opts: { status?: ProposalStatus } = {},
): Promise<Array<{ reportPath: string; reportDate: string; proposal: ProposalItem }>> {
  const dir = proposedDir(cwd);
  let files: string[];
  try {
    files = (await fs.readdir(dir))
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
      .sort()
      .reverse();
  } catch {
    return [];
  }

  const items: Array<{ reportPath: string; reportDate: string; proposal: ProposalItem }> = [];
  for (const f of files) {
    const reportPath = path.join(dir, f);
    try {
      const report = JSON.parse(await fs.readFile(reportPath, "utf-8")) as DreamReport;
      for (const p of report.proposals ?? []) {
        if (!opts.status || p.status === opts.status) {
          items.push({ reportPath, reportDate: report.date, proposal: p });
        }
      }
    } catch {
      // ignore malformed report
    }
  }
  return items;
}

async function applyProposalOperation(cwd: string, proposal: ProposalItem): Promise<boolean> {
  switch (proposal.operation) {
    case "append_taste_rule": {
      const category =
        proposal.payload.category === "never" || proposal.payload.category === "criterion"
          ? proposal.payload.category
          : "always";
      const rule = String(proposal.payload.rule ?? proposal.title);
      const res = await appendTasteRule(cwd, category, rule);
      return res.appended || res.reason === "duplicate";
    }
    case "append_skill_lesson": {
      const skill = String(proposal.payload.skill ?? "");
      const title = String(proposal.payload.lessonTitle ?? proposal.title);
      const detail = String(proposal.payload.detail ?? proposal.rationale);
      const kind = proposal.payload.kind === "anti-pattern" ? "anti-pattern" : "failure-mode";
      if (!skill) return false;
      const res = await appendSkillLesson(cwd, { skill, kind, title, detail });
      return res.appended || res.reason === "duplicate";
    }
    case "create_skill_draft": {
      const skillName = String(proposal.payload.skillName ?? "custom-skill");
      const filePath = skillFilePath(cwd, skillName);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await ensureJeoGitignore(cwd).catch(() => {});
      const exists = await fs.stat(filePath).then(() => true).catch(() => false);
      if (exists) return true;
      const content = String(
        proposal.payload.markdown ??
          `---\nname: ${skillName}\ndescription: Auto-drafted from recurring briefs.\n---\n\n1. Follow standard brief criteria.\n`,
      );
      await fs.writeFile(filePath, content, "utf-8");
      return true;
    }
    case "record_memory": {
      const title = String(proposal.payload.memoryTitle ?? proposal.title);
      const description = String(proposal.payload.description ?? proposal.rationale);
      const body = String(proposal.payload.body ?? proposal.rationale);
      const tags = Array.isArray(proposal.payload.tags)
        ? proposal.payload.tags.filter((t): t is string => typeof t === "string")
        : [];
      const res = await recordFailedAttempt(cwd, { title, description, body, tags });
      return res.recorded;
    }
    case "flag_stale_memory": {
      const auditPath = path.join(cwd, ".jeo", "memory", "stale-audit.md");
      await fs.mkdir(path.dirname(auditPath), { recursive: true });
      const line = `- [${proposal.date}] Review stale/oversized concept: **${proposal.title}** (${proposal.rationale})\n`;
      await fs.appendFile(auditPath, line, "utf-8");
      return true;
    }
    default:
      return false;
  }
}

function formatProposalMarkdown(report: DreamReport): string {
  const lines: string[] = [
    `# Nightly Dream Review — ${report.date}`,
    `Generated: ${report.generatedAt}`,
    ``,
    `## Signals Inspected`,
    `- Execution traces: ${report.signals.tracesCount}`,
    `- Decision/rejection log entries: ${report.signals.decisionsCount}`,
    `- Recurring brief candidates: ${report.signals.recurringBriefsCount}`,
    `- Stale OKF concepts: ${report.signals.staleConceptsCount}`,
    `- Oversized OKF concepts (>1 page): ${report.signals.oversizedConceptsCount}`,
    `- Failing eval cases: ${report.signals.failingEvalCasesCount}`,
    ``,
    `## Proposed Changes (${report.proposals.length})`,
  ];

  if (report.proposals.length === 0) {
    lines.push("- No new proposals for this window.");
  } else {
    for (const p of report.proposals) {
      lines.push(
        ``,
        `### [${p.status.toUpperCase()}] ${p.id} · ${p.title}`,
        `- Category: \`${p.category}\` (trustKey: \`${p.trustKey}\`)`,
        `- Target: \`${p.targetPath}\``,
        `- Rationale: ${p.rationale}`,
        ...(p.evidence.length > 0 ? [`- Evidence: ${p.evidence.join(" | ")}`] : []),
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * Run nightly/batch Dream Review over traces, decisions, recurring briefs, memory health,
 * and eval results. Never modifies live files unless `autoApplyTrusted: true` AND the
 * proposal's `trustKey` has earned `mode: "auto"` (>= 10 consecutive unedited approvals).
 */
export async function runDreamReview(
  cwd: string,
  opts: {
    days?: number;
    date?: string;
    llmCall?: EvalLlmCall;
    minBriefRepeats?: number;
    minRejectionsForTaste?: number;
    autoApplyTrusted?: boolean;
    staleDays?: number;
  } = {},
): Promise<DreamRunResult> {
  const now = new Date();
  const date = opts.date ?? now.toISOString().slice(0, 10);
  const cutoffMs = now.getTime() - (opts.days ?? 7) * 24 * 60 * 60 * 1000;

  const [allTraces, allDecisions, recurringBriefs, memHealth, evalFailures, existingProposals, trustState] =
    await Promise.all([
      loadRecentTraces(cwd, { limit: 200 }).catch(() => []),
      loadDecisionEvents(cwd, 50).catch(() => []),
      detectRecurringBriefs(cwd, opts.minBriefRepeats ?? 2).catch(() => []),
      auditMemoryHealth(cwd, { staleDays: opts.staleDays }).catch(() => ({
        totalConcepts: 0,
        stale: [],
        oversized: [],
        lint: { orphans: [], brokenLinks: [], duplicates: [] },
      })),
      loadRecentEvalFailures(cwd).catch(() => []),
      loadProposals(cwd).catch(() => []),
      loadTrustState(cwd),
    ]);

  const traces = allTraces.filter((t) => {
    const ms = new Date(t.timestamp).getTime();
    return Number.isNaN(ms) || ms >= cutoffMs;
  });
  const traceSummary = summarizeTraces(traces);

  const existingKeys = new Set(
    existingProposals.map((x) => `${x.proposal.category}:${x.proposal.targetPath}:${x.proposal.title}`.toLowerCase()),
  );
  const candidates: ProposalItem[] = [];

  const pushUnique = (
    item: Omit<ProposalItem, "id" | "date" | "status" | "createdAt">,
  ) => {
    const dedupe = `${item.category}:${item.targetPath}:${item.title}`.toLowerCase();
    if (existingKeys.has(dedupe)) return;
    existingKeys.add(dedupe);
    candidates.push({
      id: `prop-${crypto.randomUUID().slice(0, 8)}`,
      date,
      status: "pending",
      createdAt: now.toISOString(),
      ...item,
    });
  };

  // 1. Recurring trace failure tags -> memory_update + matching skill_lesson
  for (const tagItem of traceSummary.recurringTags) {
    if (tagItem.count < 2) continue;
    const samplePrompts = traces
      .filter((t) => t.failureTags.includes(tagItem.tag))
      .map((t) => t.promptPreview)
      .filter(Boolean)
      .slice(0, 3);
    pushUnique({
      category: "memory_update",
      trustKey: "memory_update",
      targetPath: ".jeo/memory/failed/",
      title: `Recurring execution tag: ${tagItem.tag} (${tagItem.count}x)`,
      rationale: `Observed '${tagItem.tag}' ${tagItem.count} times across ${traces.length} trace(s).`,
      evidence: samplePrompts,
      operation: "record_memory",
      payload: {
        memoryTitle: `Recurring failure tag: ${tagItem.tag}`,
        description: `Occurred ${tagItem.count} times in recent runs; verify before retrying.`,
        body: `Sample tasks:\n${samplePrompts.map((p) => `- ${p}`).join("\n")}`,
        tags: [tagItem.tag, "dream-review"],
      },
    });

    const matchedSkill = matchLessonToSkill(samplePrompts.join(" "), cwd);
    if (matchedSkill) {
      pushUnique({
        category: "skill_lesson",
        trustKey: `skill_lesson:${matchedSkill}`,
        targetPath: `.jeo/skills/${matchedSkill}.md`,
        title: `Guard against ${tagItem.tag} in ${matchedSkill}`,
        rationale: `Repeated '${tagItem.tag}' failures occurred on tasks routed to '${matchedSkill}'.`,
        evidence: samplePrompts,
        operation: "append_skill_lesson",
        payload: {
          skill: matchedSkill,
          kind: "failure-mode",
          lessonTitle: `Recurring ${tagItem.tag}`,
          detail: `Observed ${tagItem.count}x in traces; verify inputs and test before calling done.`,
        },
      });
    }
  }

  // 2. Eval failures -> skill_lesson
  for (const ef of evalFailures.slice(0, 5)) {
    pushUnique({
      category: "skill_lesson",
      trustKey: `skill_lesson:${ef.skill}`,
      targetPath: `.jeo/skills/${ef.skill}.md`,
      title: `Fix failing eval case ${ef.caseId} in ${ef.skill}`,
      rationale: ef.reason,
      evidence: [`evals/${ef.skill}/cases/${ef.caseId}`],
      operation: "append_skill_lesson",
      payload: {
        skill: ef.skill,
        kind: "failure-mode",
        lessonTitle: `Eval failure (${ef.caseId})`,
        detail: ef.reason,
      },
    });
  }

  // 3. Recurring briefs -> skill_draft
  for (const rb of recurringBriefs) {
    pushUnique({
      category: "skill_draft",
      trustKey: "skill_draft",
      targetPath: `.jeo/skills/${rb.recommendedSkillName}.md`,
      title: `Promote recurring brief '${rb.category}' (${rb.count}x) to skill`,
      rationale: `Brief category '${rb.category}' appeared ${rb.count} times; turning it into a SKILL.md eliminates repeat prompting.`,
      evidence: rb.sampleTitles,
      operation: "create_skill_draft",
      payload: {
        skillName: rb.recommendedSkillName,
        markdown: [
          `---`,
          `name: ${rb.recommendedSkillName}`,
          `description: Standard workflow for ${rb.category} requests (promoted from ${rb.count} recurring briefs).`,
          `---`,
          `1. Read required context and reference files before drafting.`,
          `2. Match the completion criteria and format constraints from prior ${rb.category} briefs.`,
          `3. Run verification checks before finishing.`,
          ``,
        ].join("\n"),
      },
    });
  }

  // 4. Rejections/decisions -> taste_rule (LLM extraction if provided, else deterministic grouping)
  const negDecisions = allDecisions.filter((d) => d.decision === "reject" || d.decision === "modify");
  if (allDecisions.length >= (opts.minRejectionsForTaste ?? 2) && negDecisions.length > 0) {
    if (opts.llmCall) {
      const extracted = await extractHiddenRules(cwd, { limit: 20, llmCall: opts.llmCall }).catch(
        () => ({ decisionsAnalyzed: 0, rules: [] }),
      );
      for (const r of extracted.rules) {
        pushUnique({
          category: "taste_rule",
          trustKey: "taste_rule",
          targetPath: ".jeo/taste.md",
          title: r.rule,
          rationale: r.rationale || "Extracted from recent approve/modify/reject history.",
          evidence: r.evidenceIds,
          operation: "append_taste_rule",
          payload: {
            category: r.category,
            rule: r.rule,
          },
        });
      }
    } else {
      const byReason = new Map<string, string[]>();
      for (const d of negDecisions) {
        const key = d.reason.trim();
        const ids = byReason.get(key) ?? [];
        ids.push(d.id);
        byReason.set(key, ids);
      }
      for (const [reason, ids] of byReason.entries()) {
        if (ids.length >= 2 || negDecisions.length >= 3) {
          pushUnique({
            category: "taste_rule",
            trustKey: "taste_rule",
            targetPath: ".jeo/taste.md",
            title: `Avoid: ${reason}`,
            rationale: `Recorded ${ids.length} rejection/modification event(s) citing '${reason}'.`,
            evidence: ids,
            operation: "append_taste_rule",
            payload: {
              category: "never",
              rule: `Avoid ${reason}`,
            },
          });
        }
      }
    }
  }

  // 5. Stale or oversized OKF memory concepts -> memory_prune
  for (const s of memHealth.stale.slice(0, 5)) {
    pushUnique({
      category: "memory_prune",
      trustKey: "memory_prune",
      targetPath: `.jeo/memory/${s.relPath}`,
      title: `Re-verify or archive stale concept: ${s.title}`,
      rationale: s.reason,
      evidence: [s.relPath],
      operation: "flag_stale_memory",
      payload: { relPath: s.relPath, title: s.title, reason: s.reason },
    });
  }
  for (const o of memHealth.oversized.slice(0, 3)) {
    pushUnique({
      category: "memory_prune",
      trustKey: "memory_prune",
      targetPath: `.jeo/memory/${o.relPath}`,
      title: `Split oversized concept (>1 page): ${o.title}`,
      rationale: `${o.chars} chars exceeds the 1-page ceiling (~3000 chars), risking lost-in-the-middle recall.`,
      evidence: [o.relPath],
      operation: "flag_stale_memory",
      payload: { relPath: o.relPath, title: o.title, chars: o.chars },
    });
  }

  // Apply ONLY if autoApplyTrusted=true AND trustState[trustKey].mode === "auto"
  let autoAppliedCount = 0;
  if (opts.autoApplyTrusted) {
    for (const p of candidates) {
      const trust = trustState[p.trustKey] ?? trustState[p.category];
      if (trust?.mode === "auto") {
        const ok = await applyProposalOperation(cwd, p).catch(() => false);
        if (ok) {
          p.status = "auto_applied";
          p.decidedAt = now.toISOString();
          p.decisionNote = `Auto-applied via trusted mode (${trust.consecutiveUneditedApprovals} consecutive unedited approvals).`;
          autoAppliedCount++;
        }
      }
    }
  }

  const report: DreamReport = {
    date,
    generatedAt: now.toISOString(),
    cwd,
    signals: {
      tracesCount: traces.length,
      decisionsCount: allDecisions.length,
      recurringBriefsCount: recurringBriefs.length,
      staleConceptsCount: memHealth.stale.length,
      oversizedConceptsCount: memHealth.oversized.length,
      failingEvalCasesCount: evalFailures.length,
    },
    proposals: candidates,
  };

  const dir = proposedDir(cwd);
  await fs.mkdir(dir, { recursive: true });
  await ensureJeoGitignore(cwd).catch(() => {});

  const jsonPath = path.join(dir, `${date}.json`);
  const markdownPath = path.join(dir, `${date}.md`);

  // Merge with existing report for the same date if already present
  let finalReport = report;
  try {
    const existingRaw = await fs.readFile(jsonPath, "utf-8");
    const existingReport = JSON.parse(existingRaw) as DreamReport;
    if (Array.isArray(existingReport.proposals)) {
      finalReport = {
        ...report,
        proposals: [...existingReport.proposals, ...report.proposals],
      };
    }
  } catch {
    // fresh file for this date
  }

  await fs.writeFile(jsonPath, JSON.stringify(finalReport, null, 2) + "\n", "utf-8");
  await fs.writeFile(markdownPath, formatProposalMarkdown(finalReport), "utf-8");

  return {
    report: finalReport,
    jsonPath,
    markdownPath,
    autoAppliedCount,
    pendingCount: finalReport.proposals.filter((p) => p.status === "pending").length,
  };
}

/**
 * Approve or reject a proposal from `.jeo/proposed/*.json`, updating progressive trust state:
 *   - Approve without edits -> increments consecutiveUneditedApprovals; promotes to "auto" at >= 10.
 *   - Approve with edits or Reject -> resets streak to 0 and keeps/downgrades to "draft".
 *   - Reject also appends a decision entry to `.jeo/memory/rejections.jsonl`.
 */
export async function decideProposal(
  cwd: string,
  opts: {
    proposalId: string;
    decision: "approve" | "reject";
    edited?: boolean;
    feedback?: string;
  },
): Promise<DecideProposalResult> {
  const all = await loadProposals(cwd);
  const match =
    all.find((x) => x.proposal.id === opts.proposalId) ??
    all.find((x) => x.proposal.id.startsWith(opts.proposalId));
  if (!match) {
    throw new Error(`Proposal '${opts.proposalId}' not found in ${proposedDir(cwd)}`);
  }

  const reportRaw = await fs.readFile(match.reportPath, "utf-8");
  const report = JSON.parse(reportRaw) as DreamReport;
  const target = report.proposals.find((p) => p.id === match.proposal.id);
  if (!target) {
    throw new Error(`Proposal '${opts.proposalId}' missing from ${match.reportPath}`);
  }

  const nowIso = new Date().toISOString();
  const trustState = await loadTrustState(cwd);
  const currentTrust: TrustEntry = trustState[target.trustKey] ?? {
    key: target.trustKey,
    mode: "draft",
    consecutiveUneditedApprovals: 0,
    totalApprovals: 0,
    totalRejections: 0,
    lastUpdatedAt: nowIso,
  };

  let applied = false;
  let promotedToAuto = false;

  if (opts.decision === "approve") {
    applied = await applyProposalOperation(cwd, target);
    target.status = "approved";
    target.decidedAt = nowIso;
    if (opts.feedback) target.decisionNote = opts.feedback;

    currentTrust.totalApprovals += 1;
    if (opts.edited) {
      currentTrust.consecutiveUneditedApprovals = 0;
      currentTrust.mode = "draft";
    } else {
      currentTrust.consecutiveUneditedApprovals += 1;
      if (
        currentTrust.consecutiveUneditedApprovals >= TRUST_PROMOTION_THRESHOLD &&
        currentTrust.mode !== "auto"
      ) {
        currentTrust.mode = "auto";
        currentTrust.promotedAt = nowIso;
        promotedToAuto = true;
      }
    }
  } else {
    target.status = "rejected";
    target.decidedAt = nowIso;
    target.decisionNote = opts.feedback ?? "Rejected by user";

    currentTrust.totalRejections += 1;
    currentTrust.consecutiveUneditedApprovals = 0;
    currentTrust.mode = "draft";

    await recordDecisionEvent(cwd, {
      decision: "reject",
      source: "dream",
      reason: opts.feedback ?? `Rejected dream proposal: ${target.title}`,
      violatedRule: target.category,
      taskPreview: target.targetPath,
      dedupeKey: `dream:${target.id}:reject`,
    }).catch(() => {});
  }

  currentTrust.lastUpdatedAt = nowIso;
  trustState[target.trustKey] = currentTrust;
  await saveTrustState(cwd, trustState);

  await fs.writeFile(match.reportPath, JSON.stringify(report, null, 2) + "\n", "utf-8");
  const mdPath = match.reportPath.replace(/\.json$/, ".md");
  await fs.writeFile(mdPath, formatProposalMarkdown(report), "utf-8");

  return {
    proposal: target,
    applied,
    trustEntry: currentTrust,
    promotedToAuto,
    reportPath: match.reportPath,
  };
}

/**
 * Generate a ready-to-install recurring schedule (macOS launchd, POSIX cron, or GitHub Actions)
 * for nightly Dream Review (`jeo dream run --auto-apply-trusted`).
 */
export function generateDreamSchedule(
  cwd: string,
  opts: {
    kind?: "launchd" | "cron" | "github-actions";
    hour?: number;
    minute?: number;
    autoApplyTrusted?: boolean;
  } = {},
): { kind: string; content: string; suggestedPath: string } {
  const kind = opts.kind ?? "launchd";
  const hour = Math.max(0, Math.min(23, opts.hour ?? 23));
  const minute = Math.max(0, Math.min(59, opts.minute ?? 0));
  const flag = opts.autoApplyTrusted !== false ? " --auto-apply-trusted" : "";

  if (kind === "cron") {
    return {
      kind,
      suggestedPath: "crontab -e",
      content: `${minute} ${hour} * * * cd "${cwd}" && jeo dream run${flag} >> "${cwd}/.jeo/proposed/dream.log" 2>&1`,
    };
  }

  if (kind === "github-actions") {
    const utcHour = (hour + 15) % 24;
    return {
      kind,
      suggestedPath: ".github/workflows/jeo-dream.yml",
      content: [
        `name: jeo-nightly-dream`,
        `on:`,
        `  schedule:`,
        `    - cron: '${minute} ${utcHour} * * *'`,
        `  workflow_dispatch: {}`,
        `jobs:`,
        `  dream:`,
        `    runs-on: ubuntu-latest`,
        `    steps:`,
        `      - uses: actions/checkout@v4`,
        `      - uses: oven-sh/setup-bun@v2`,
        `      - run: bun install --frozen-lockfile`,
        `      - run: bun run src/cli.ts dream run${flag}`,
        ``,
      ].join("\n"),
    };
  }

  return {
    kind: "launchd",
    suggestedPath: "~/Library/LaunchAgents/com.jeo-code.dream.plist",
    content: [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
      `<plist version="1.0">`,
      `<dict>`,
      `  <key>Label</key><string>com.jeo-code.dream</string>`,
      `  <key>WorkingDirectory</key><string>${cwd}</string>`,
      `  <key>ProgramArguments</key>`,
      `  <array>`,
      `    <string>jeo</string>`,
      `    <string>dream</string>`,
      `    <string>run</string>`,
      ...(opts.autoApplyTrusted !== false ? [`    <string>--auto-apply-trusted</string>`] : []),
      `  </array>`,
      `  <key>StartCalendarInterval</key>`,
      `  <dict>`,
      `    <key>Hour</key><integer>${hour}</integer>`,
      `    <key>Minute</key><integer>${minute}</integer>`,
      `  </dict>`,
      `  <key>StandardOutPath</key><string>${cwd}/.jeo/proposed/dream.log</string>`,
      `  <key>StandardErrorPath</key><string>${cwd}/.jeo/proposed/dream.err.log</string>`,
      `</dict>`,
      `</plist>`,
      ``,
    ].join("\n"),
  };
}
