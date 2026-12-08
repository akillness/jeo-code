/**
 * Structured 5-Slot Brief, Pre-Flight Question Gate, Archival & Recurrence Detection
 *
 * Implements the guide's Part 1 briefing discipline:
 *   1. Goal (what + why it matters)
 *   2. Context (audience, existing files/state)
 *   3. Done criteria (deliverable, format, length)
 *   4. Avoid (anti-patterns, past rejections)
 *   5. Verification (checks before showing)
 *   + Good/Bad examples and up to 5 pre-flight clarification questions.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { z } from "zod";
import { ensureJeoGitignore } from "../state";

export const BriefSlotSchema = z.enum([
  "goal",
  "context",
  "doneCriteria",
  "avoid",
  "verification",
]);
export type BriefSlot = z.infer<typeof BriefSlotSchema>;

export const StructuredBriefSchema = z.object({
  title: z.string().optional(),
  category: z.string().optional(),
  goal: z.string().min(1),
  context: z.string().optional(),
  doneCriteria: z.string().optional(),
  avoid: z.string().optional(),
  verification: z.string().optional(),
  examples: z
    .object({
      good: z.array(z.string()).optional(),
      bad: z.array(z.string()).optional(),
    })
    .optional(),
  maxQuestions: z.number().int().min(1).max(5).optional(),
  askContrarian: z.boolean().optional(),
});

export type StructuredBrief = z.infer<typeof StructuredBriefSchema>;

export interface BriefLintReport {
  ok: boolean;
  score: number;
  maxScore: number;
  presentSlots: BriefSlot[];
  missingSlots: BriefSlot[];
  suggestedQuestions: string[];
}

export interface ArchivedBriefRecord {
  id: string;
  archivedAt: string;
  signature: string;
  category: string;
  title: string;
  runId?: string;
  brief: StructuredBrief;
  rawPrompt?: string;
}

export interface RecurringBriefCandidate {
  signature: string;
  category: string;
  count: number;
  sampleTitles: string[];
  latestArchivedAt: string;
  recommendedSkillName: string;
}

const SLOT_QUESTIONS: Record<BriefSlot, string> = {
  goal: "What is the exact goal and why does it matter right now?",
  context: "Who is the audience, and which existing files or data sources must be read first?",
  doneCriteria: "What is the exact deliverable, structure/format, and length/scope limit?",
  avoid: "What mistakes, phrasing, or approaches must be explicitly avoided?",
  verification: "How should the output be verified or tested before presenting it?",
};

const TEXT_SLOT_PATTERNS: Record<BriefSlot, RegExp> = {
  goal: /(?:목표|goal|objective|purpose|왜|because|so that|in order to)/i,
  context: /(?:맥락|context|audience|대상|files?|read\s+first|참고|경로|src\/|\.md|\.csv|\.ts)/i,
  doneCriteria: /(?:완료\s*기준|done\s*criteria|acceptance|deliverable|format|형식|분량|words?|under\s+\d+|output)/i,
  avoid: /(?:피할\s*것|avoid|do\s+not|don't|never|금지|절대|anti-pattern)/i,
  verification: /(?:검수|검증|verify|verification|test|check|bun\s+test|assert|validate)/i,
};

export function parseBrief(input: unknown): StructuredBrief | null {
  if (!input || typeof input !== "object") return null;
  const parsed = StructuredBriefSchema.safeParse(input);
  return parsed.success ? parsed.data : null;
}

/**
 * Evaluate a structured brief or free-form prompt against the 5-slot brief standard.
 * Generates up to `maxQuestions` (capped 1..5) targeted clarification questions.
 */
export function lintBrief(
  briefOrPrompt: StructuredBrief | string,
  opts: { maxQuestions?: number } = {},
): BriefLintReport {
  const presentSlots: BriefSlot[] = [];
  const missingSlots: BriefSlot[] = [];

  if (typeof briefOrPrompt === "string") {
    const text = briefOrPrompt.trim();
    const maxQ = Math.max(1, Math.min(5, opts.maxQuestions ?? 5));
    const hasGoal = text.length >= 12 && (TEXT_SLOT_PATTERNS.goal.test(text) || text.split(/\s+/).length >= 5);
    const checkSlot = (slot: BriefSlot, ok: boolean) => {
      if (ok) presentSlots.push(slot);
      else missingSlots.push(slot);
    };
    checkSlot("goal", hasGoal);
    checkSlot("context", TEXT_SLOT_PATTERNS.context.test(text));
    checkSlot("doneCriteria", TEXT_SLOT_PATTERNS.doneCriteria.test(text));
    checkSlot("avoid", TEXT_SLOT_PATTERNS.avoid.test(text));
    checkSlot("verification", TEXT_SLOT_PATTERNS.verification.test(text));

    return {
      ok: missingSlots.length === 0,
      score: presentSlots.length,
      maxScore: 5,
      presentSlots,
      missingSlots,
      suggestedQuestions: missingSlots.slice(0, maxQ).map((s) => SLOT_QUESTIONS[s]),
    };
  }

  const maxQ = Math.max(1, Math.min(5, opts.maxQuestions ?? briefOrPrompt.maxQuestions ?? 5));
  const check = (slot: BriefSlot, val?: string) => {
    if (typeof val === "string" && val.trim().length >= 3) {
      presentSlots.push(slot);
    } else {
      missingSlots.push(slot);
    }
  };
  check("goal", briefOrPrompt.goal);
  check("context", briefOrPrompt.context);
  check("doneCriteria", briefOrPrompt.doneCriteria);
  check("avoid", briefOrPrompt.avoid);
  check("verification", briefOrPrompt.verification);

  return {
    ok: missingSlots.length === 0,
    score: presentSlots.length,
    maxScore: 5,
    presentSlots,
    missingSlots,
    suggestedQuestions: missingSlots.slice(0, maxQ).map((s) => SLOT_QUESTIONS[s]),
  };
}

export function renderBriefPrompt(
  brief: StructuredBrief,
  extraAnswers: string[] = [],
): string {
  const lines: string[] = [];
  if (brief.title?.trim()) {
    lines.push(`# Brief: ${brief.title.trim()}`);
  }
  lines.push(`Goal: ${brief.goal.trim()}`);
  if (brief.context?.trim()) lines.push(`Context: ${brief.context.trim()}`);
  if (brief.doneCriteria?.trim()) lines.push(`Done Criteria: ${brief.doneCriteria.trim()}`);
  if (brief.avoid?.trim()) lines.push(`Avoid: ${brief.avoid.trim()}`);
  if (brief.verification?.trim()) lines.push(`Verification: ${brief.verification.trim()}`);

  if (brief.examples?.good?.length) {
    lines.push("", "Preferred Examples:");
    for (const ex of brief.examples.good) {
      if (ex.trim()) lines.push(`- [GOOD] ${ex.trim()}`);
    }
  }
  if (brief.examples?.bad?.length) {
    lines.push("", "Rejected Examples (Do Not Imitate):");
    for (const ex of brief.examples.bad) {
      if (ex.trim()) lines.push(`- [BAD] ${ex.trim()}`);
    }
  }

  const cleanAnswers = extraAnswers.map((a) => a.trim()).filter(Boolean);
  if (cleanAnswers.length > 0) {
    lines.push("", "Clarification Answers:");
    cleanAnswers.forEach((ans, idx) => lines.push(`${idx + 1}. ${ans}`));
  }

  if (brief.askContrarian !== false) {
    lines.push(
      "",
      "Before executing, briefly check: if this were your own project, what would you do differently or what risk might be missing?",
    );
  }

  return lines.join("\n");
}

function slugify(input: string, maxLen = 40): string {
  const s = input
    .toLowerCase()
    .replace(/[^a-z0-9가-힣]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen);
  return s || "brief";
}

export function computeBriefSignature(brief: StructuredBrief): string {
  const raw = (brief.category?.trim() || brief.title?.trim() || brief.goal.trim())
    .toLowerCase()
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, "")
    .replace(/[^a-z0-9가-힣\s-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const tokens = raw.split(" ").filter(Boolean).slice(0, 6);
  return tokens.join("-") || "general-brief";
}

export function briefsDir(cwd: string): string {
  return path.join(cwd, ".jeo", "briefs");
}

export async function archiveBrief(
  cwd: string,
  brief: StructuredBrief,
  meta: { runId?: string; prompt?: string } = {},
): Promise<{ filePath: string; signature: string; record: ArchivedBriefRecord }> {
  const dir = briefsDir(cwd);
  await fs.mkdir(dir, { recursive: true });
  await ensureJeoGitignore(cwd).catch(() => {});

  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const id = crypto.randomUUID().slice(0, 8);
  const title = (brief.title?.trim() || brief.goal.trim()).slice(0, 120);
  const signature = computeBriefSignature(brief);
  const category = (brief.category?.trim() || signature).toLowerCase();

  const record: ArchivedBriefRecord = {
    id,
    archivedAt: now.toISOString(),
    signature,
    category,
    title,
    ...(meta.runId ? { runId: meta.runId } : {}),
    brief,
    ...(meta.prompt ? { rawPrompt: meta.prompt.slice(0, 2000) } : {}),
  };

  const fileName = `${day}-${slugify(category, 28)}-${id}.json`;
  const filePath = path.join(dir, fileName);
  await fs.writeFile(filePath, JSON.stringify(record, null, 2) + "\n", "utf-8");
  return { filePath, signature, record };
}

export async function loadArchivedBriefs(cwd: string): Promise<ArchivedBriefRecord[]> {
  const dir = briefsDir(cwd);
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return [];
  }
  const records: ArchivedBriefRecord[] = [];
  for (const name of entries.sort()) {
    if (!name.endsWith(".json")) continue;
    try {
      const raw = await fs.readFile(path.join(dir, name), "utf-8");
      const parsed = JSON.parse(raw) as ArchivedBriefRecord;
      if (parsed && typeof parsed.signature === "string" && parsed.brief) {
        records.push(parsed);
      }
    } catch {
      // skip malformed archive entries
    }
  }
  return records;
}

/**
 * Scan `.jeo/briefs/*.json` for recurring brief topics/categories that should
 * graduate into a reusable `SKILL.md`.
 */
export async function detectRecurringBriefs(
  cwd: string,
  minOccurrences = 2,
): Promise<RecurringBriefCandidate[]> {
  const records = await loadArchivedBriefs(cwd);
  const grouped = new Map<
    string,
    { category: string; titles: string[]; latestArchivedAt: string }
  >();

  for (const r of records) {
    const key = (r.category || r.signature).toLowerCase();
    const bucket = grouped.get(key) ?? {
      category: r.category || r.signature,
      titles: [],
      latestArchivedAt: r.archivedAt,
    };
    bucket.titles.push(r.title);
    if (r.archivedAt > bucket.latestArchivedAt) {
      bucket.latestArchivedAt = r.archivedAt;
    }
    grouped.set(key, bucket);
  }

  const out: RecurringBriefCandidate[] = [];
  for (const [signature, b] of grouped.entries()) {
    if (b.titles.length >= minOccurrences) {
      out.push({
        signature,
        category: b.category,
        count: b.titles.length,
        sampleTitles: Array.from(new Set(b.titles)).slice(0, 5),
        latestArchivedAt: b.latestArchivedAt,
        recommendedSkillName: slugify(signature, 32),
      });
    }
  }
  return out.sort((a, b) => b.count - a.count || b.latestArchivedAt.localeCompare(a.latestArchivedAt));
}
