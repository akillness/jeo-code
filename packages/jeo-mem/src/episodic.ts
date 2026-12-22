import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { buildHybridFtsQuery } from "./hybrid.ts";

export interface EpisodicTurnInput {
  ts?: number;
  host?: string;
  sessionId?: string;
  project?: string;
  role?: string;
  promptText: string;
  outputText?: string;
  distilled?: boolean | number;
}

export interface EpisodicTurn {
  id: number;
  ts: number;
  host: string;
  sessionId: string;
  project: string;
  role: string;
  contentHash: string;
  promptText: string;
  outputText: string;
  distilled: number;
}

export interface EpisodicStats {
  total: number;
  undistilled: number;
  distilled: number;
  latestTs: number | null;
}

interface TurnDbRow {
  id: number;
  ts: number;
  host: string;
  session_id: string;
  project: string;
  role: string;
  content_hash: string;
  prompt_text: string;
  output_text: string;
  distilled: number;
}

const mapTurn = (r: TurnDbRow): EpisodicTurn => ({
  id: r.id,
  ts: r.ts,
  host: r.host,
  sessionId: r.session_id,
  project: r.project,
  role: r.role,
  contentHash: r.content_hash,
  promptText: r.prompt_text,
  outputText: r.output_text,
  distilled: r.distilled,
});

function computeTurnHash(role: string, project: string, promptText: string, outputText: string): string {
  return createHash("sha256")
    .update(`${role}\0${project}\0${promptText}\0${outputText}`)
    .digest("hex");
}

export function appendEpisodicTurn(
  db: Database,
  input: EpisodicTurnInput,
): { inserted: boolean; id: number | null; contentHash: string } {
  const ts = typeof input.ts === "number" && Number.isFinite(input.ts) ? Math.floor(input.ts) : Date.now();
  const host = (input.host ?? hostname()).trim() || "local";
  const sessionId = (input.sessionId ?? "default").trim() || "default";
  const project = (input.project ?? "default").trim() || "default";
  const role = (input.role ?? "user").trim() || "user";
  const promptText = input.promptText ?? "";
  const outputText = input.outputText ?? "";
  const distilled = input.distilled ? 1 : 0;
  const contentHash = computeTurnHash(role, project, promptText, outputText);

  const res = db
    .query(
      `INSERT OR IGNORE INTO episodic_turns
       (ts, host, session_id, project, role, content_hash, prompt_text, output_text, distilled)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(ts, host, sessionId, project, role, contentHash, promptText, outputText, distilled);

  if (res.changes > 0) {
    return { inserted: true, id: Number(res.lastInsertRowid), contentHash };
  }
  const existing = db
    .query<{ id: number }, [string]>("SELECT id FROM episodic_turns WHERE content_hash = ?")
    .get(contentHash);
  return { inserted: false, id: existing?.id ?? null, contentHash };
}

export function searchEpisodicTurns(db: Database, query: string, limit = 10): EpisodicTurn[] {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 10)));
  const trimmed = query.trim();
  if (!trimmed) {
    return db
      .query<TurnDbRow, [number]>(
        `SELECT id, ts, host, session_id, project, role, content_hash, prompt_text, output_text, distilled
         FROM episodic_turns
         ORDER BY ts DESC, id DESC
         LIMIT ?`,
      )
      .all(safeLimit)
      .map(mapTurn);
  }

  const ftsQ = buildHybridFtsQuery(trimmed);
  if (!ftsQ) return [];
  try {
    return db
      .query<TurnDbRow, [string, number]>(
        `SELECT t.id, t.ts, t.host, t.session_id, t.project, t.role, t.content_hash, t.prompt_text, t.output_text, t.distilled
         FROM episodic_fts f
         JOIN episodic_turns t ON t.id = f.rowid
         WHERE episodic_fts MATCH ?
         ORDER BY bm25(episodic_fts) ASC, t.ts DESC, t.id DESC
         LIMIT ?`,
      )
      .all(ftsQ, safeLimit)
      .map(mapTurn);
  } catch {
    return [];
  }
}

export function getUndistilledTurns(db: Database, limit = 50): EpisodicTurn[] {
  const safeLimit = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 50)));
  return db
    .query<TurnDbRow, [number]>(
      `SELECT id, ts, host, session_id, project, role, content_hash, prompt_text, output_text, distilled
       FROM episodic_turns
       WHERE distilled = 0
       ORDER BY ts ASC, id ASC
       LIMIT ?`,
    )
    .all(safeLimit)
    .map(mapTurn);
}

export function markTurnsDistilled(db: Database, ids: readonly number[]): number {
  if (ids.length === 0) return 0;
  let updated = 0;
  for (let i = 0; i < ids.length; i += 400) {
    const batch = ids.slice(i, i + 400);
    const ph = batch.map(() => "?").join(",");
    const res = db
      .query(`UPDATE episodic_turns SET distilled = 1 WHERE id IN (${ph})`)
      .run(...batch);
    updated += res.changes;
  }
  return updated;
}

export function getEpisodicStats(db: Database): EpisodicStats {
  const row = db
    .query<{ total: number; undistilled: number; latest_ts: number | null }, []>(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN distilled = 0 THEN 1 ELSE 0 END), 0) AS undistilled,
              MAX(ts) AS latest_ts
       FROM episodic_turns`,
    )
    .get();
  const total = row?.total ?? 0;
  const undistilled = row?.undistilled ?? 0;
  return {
    total,
    undistilled,
    distilled: total - undistilled,
    latestTs: row?.latest_ts ?? null,
  };
}
