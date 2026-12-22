import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { matchGlobs } from "./query.ts";

export const DEFAULT_EMBED_URL = "http://127.0.0.1:18018/v1/embeddings";
export const DEFAULT_RERANK_URL = "http://127.0.0.1:18019/v1/rerank";
export const DEFAULT_TIMEOUT_MS = 5_000;
export const DEFAULT_BACKOFF_MS = 30_000;
export const RRF_K = 60;

interface BreakerState {
  openUntil: number;
  lastError: string;
}

const breakers = new Map<string, BreakerState>();

export function resetCircuitBreakers(): void {
  breakers.clear();
}

function resolveEmbedUrl(explicit?: string): string {
  return explicit?.trim() || process.env.JEO_EMBED_URL?.trim() || DEFAULT_EMBED_URL;
}

function resolveRerankUrl(explicit?: string): string {
  return explicit?.trim() || process.env.JEO_RERANK_URL?.trim() || DEFAULT_RERANK_URL;
}

function checkBreaker(url: string): string | null {
  const st = breakers.get(url);
  if (!st) return null;
  if (Date.now() < st.openUntil) return st.lastError;
  breakers.delete(url);
  return null;
}

function tripBreaker(url: string, err: string, backoffMs: number): void {
  breakers.set(url, { openUntil: Date.now() + Math.max(0, backoffMs), lastError: err });
}

function errMsg(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err ?? "unknown error");
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function encodeVector(floats: readonly number[] | Float32Array): Buffer {
  const buf = new ArrayBuffer(floats.length * 4);
  const view = new DataView(buf);
  for (let i = 0; i < floats.length; i++) {
    view.setFloat32(i * 4, floats[i]!, true);
  }
  return Buffer.from(buf);
}

export function decodeVector(buf: Buffer | Uint8Array): Float32Array {
  if (buf.byteLength === 0 || buf.byteLength % 4 !== 0) return new Float32Array(0);
  const count = buf.byteLength / 4;
  const out = new Float32Array(count);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = 0; i < count; i++) {
    out[i] = view.getFloat32(i * 4, true);
  }
  return out;
}

export function cosineSimilarity(a: Float32Array | readonly number[], b: Float32Array | readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA <= 0 || normB <= 0) return 0;
  const sim = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Number.isFinite(sim) ? sim : 0;
}

export interface EmbedClientOptions {
  embedUrl?: string;
  timeoutMs?: number;
  backoffMs?: number;
}

export interface RerankClientOptions {
  rerankUrl?: string;
  timeoutMs?: number;
  backoffMs?: number;
}

interface EmbedResponseItem {
  embedding?: unknown;
  index?: unknown;
}

interface EmbedResponseBody {
  model?: unknown;
  data?: unknown;
}

export async function embedTexts(
  texts: readonly string[],
  opts: EmbedClientOptions = {},
): Promise<{ vectors: number[][]; model: string } | { error: string }> {
  if (texts.length === 0) return { vectors: [], model: "" };
  const url = resolveEmbedUrl(opts.embedUrl);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const backoffMs = opts.backoffMs ?? DEFAULT_BACKOFF_MS;

  const openErr = checkBreaker(url);
  if (openErr) return { error: `circuit open (${url}): ${openErr}` };

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: texts }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const msg = `HTTP ${res.status} from embed service`;
      tripBreaker(url, msg, backoffMs);
      return { error: msg };
    }
    const body = (await res.json()) as EmbedResponseBody;
    if (!Array.isArray(body?.data) || body.data.length !== texts.length) {
      const msg = "Invalid embeddings response shape";
      tripBreaker(url, msg, backoffMs);
      return { error: msg };
    }
    const vectors: number[][] = new Array(texts.length);
    for (let i = 0; i < body.data.length; i++) {
      const item = body.data[i] as EmbedResponseItem;
      const idx = typeof item?.index === "number" && Number.isInteger(item.index) ? item.index : i;
      if (idx < 0 || idx >= texts.length || !Array.isArray(item?.embedding) || item.embedding.length === 0) {
        const msg = "Invalid embedding vector entry";
        tripBreaker(url, msg, backoffMs);
        return { error: msg };
      }
      const vec: number[] = new Array(item.embedding.length);
      for (let j = 0; j < item.embedding.length; j++) {
        const v = Number(item.embedding[j]);
        if (!Number.isFinite(v)) {
          const msg = "Non-finite embedding value";
          tripBreaker(url, msg, backoffMs);
          return { error: msg };
        }
        vec[j] = v;
      }
      vectors[idx] = vec;
    }
    for (let i = 0; i < vectors.length; i++) {
      if (!vectors[i]) {
        const msg = "Missing indexed embedding vector";
        tripBreaker(url, msg, backoffMs);
        return { error: msg };
      }
    }
    const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : "unknown";
    breakers.delete(url);
    return { vectors, model };
  } catch (err) {
    const msg = errMsg(err);
    tripBreaker(url, msg, backoffMs);
    return { error: msg };
  }
}

interface RerankResponseItem {
  index?: unknown;
  relevance_score?: unknown;
}

interface RerankResponseBody {
  model?: unknown;
  results?: unknown;
}

export async function rerankTexts(
  query: string,
  documents: readonly string[],
  opts: RerankClientOptions = {},
): Promise<{ scores: Array<{ index: number; relevanceScore: number }>; model: string } | { error: string }> {
  if (documents.length === 0) return { scores: [], model: "" };
  const url = resolveRerankUrl(opts.rerankUrl);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const backoffMs = opts.backoffMs ?? DEFAULT_BACKOFF_MS;

  const openErr = checkBreaker(url);
  if (openErr) return { error: `circuit open (${url}): ${openErr}` };

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, documents }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const msg = `HTTP ${res.status} from rerank service`;
      tripBreaker(url, msg, backoffMs);
      return { error: msg };
    }
    const body = (await res.json()) as RerankResponseBody;
    if (!Array.isArray(body?.results)) {
      const msg = "Invalid rerank response shape";
      tripBreaker(url, msg, backoffMs);
      return { error: msg };
    }
    const scores: Array<{ index: number; relevanceScore: number }> = [];
    for (const raw of body.results) {
      const item = raw as RerankResponseItem;
      if (typeof item?.index !== "number" || !Number.isInteger(item.index)) continue;
      if (item.index < 0 || item.index >= documents.length) continue;
      const score = Number(item.relevance_score);
      if (!Number.isFinite(score)) continue;
      scores.push({ index: item.index, relevanceScore: score });
    }
    const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : "unknown";
    breakers.delete(url);
    return { scores, model };
  } catch (err) {
    const msg = errMsg(err);
    tripBreaker(url, msg, backoffMs);
    return { error: msg };
  }
}

export interface IndexVectorsOptions extends EmbedClientOptions {
  batchSize?: number;
  maxItems?: number;
  includeNodes?: boolean;
  includeKg?: boolean;
}

export interface VectorIndexStats {
  embedded: number;
  skipped: number;
  removed: number;
  failed: number;
  model: string;
  offlineReason?: string;
}

interface CandidateDoc {
  docKey: string;
  sourceType: "doc" | "wiki" | "symbol" | "kg";
  path: string;
  title: string;
  snippet: string;
  embedText: string;
  contentHash: string;
}

interface ChunkRow {
  id: number;
  path: string;
  lang: string;
  heading: string;
  text: string;
}

interface NodeRow {
  id: number;
  path: string;
  kind: string;
  name: string;
  start_line: number;
  end_line: number;
}

interface KgRow {
  id: string;
  name: string;
  kind: string;
  summary: string;
  source_path: string;
}

interface ExistingVecRow {
  doc_key: string;
  content_hash: string;
  model: string;
  dim: number;
}

function tableExists(db: Database, name: string): boolean {
  try {
    return db.query("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name=? LIMIT 1").get(name) !== null;
  } catch {
    return false;
  }
}

function collectVectorCandidates(db: Database, includeNodes: boolean, includeKg: boolean): CandidateDoc[] {
  const candidates: CandidateDoc[] = [];

  if (tableExists(db, "code_chunks") && tableExists(db, "code_files")) {
    const chunks = db
      .query<ChunkRow, []>(
        `SELECT c.id, f.path, f.lang, c.heading, c.text
         FROM code_chunks c JOIN code_files f ON f.id = c.file_id
         ORDER BY c.id`,
      )
      .all();
    for (const c of chunks) {
      const sourceType = c.lang === "wiki" ? "wiki" : "doc";
      const embedText = `${c.path}\n${c.heading}\n${c.text.slice(0, 1500)}`;
      candidates.push({
        docKey: `chunk:${c.id}`,
        sourceType,
        path: c.path,
        title: c.heading,
        snippet: c.text.slice(0, 600),
        embedText,
        contentHash: sha256(embedText),
      });
    }
  }

  if (includeNodes && tableExists(db, "code_nodes") && tableExists(db, "code_files")) {
    const nodes = db
      .query<NodeRow, []>(
        `SELECT n.id, f.path, n.kind, n.name, n.start_line, n.end_line
         FROM code_nodes n JOIN code_files f ON f.id = n.file_id
         WHERE n.kind <> 'module'
         ORDER BY n.exported DESC, n.id`,
      )
      .all();
    for (const n of nodes) {
      const title = `${n.kind} ${n.name}`;
      const snippet = `${n.kind} ${n.name} (${n.path}:${n.start_line}-${n.end_line})`;
      const embedText = `${n.path} ${n.kind} ${n.name}`;
      candidates.push({
        docKey: `symbol:${n.id}`,
        sourceType: "symbol",
        path: n.path,
        title,
        snippet,
        embedText,
        contentHash: sha256(embedText),
      });
    }
  }

  if (includeKg && tableExists(db, "kg_entities")) {
    const entities = db
      .query<KgRow, []>(
        `SELECT id, name, kind, summary, source_path
         FROM kg_entities
         ORDER BY id`,
      )
      .all();
    for (const e of entities) {
      const embedText = `${e.name} (${e.kind}): ${e.summary.slice(0, 1000)}`;
      candidates.push({
        docKey: `kg:${e.id}`,
        sourceType: "kg",
        path: e.source_path,
        title: e.name,
        snippet: e.summary.slice(0, 600),
        embedText,
        contentHash: sha256(embedText),
      });
    }
  }

  return candidates;
}

export async function indexDocumentVectors(
  db: Database,
  opts: IndexVectorsOptions = {},
): Promise<VectorIndexStats> {
  const batchSize = Math.max(1, Math.min(32, Math.floor(opts.batchSize ?? 32)));
  const maxItems = Math.max(0, Math.floor(opts.maxItems ?? 2_000));
  const candidates = collectVectorCandidates(db, opts.includeNodes !== false, opts.includeKg !== false);
  const candidateKeys = new Set(candidates.map((c) => c.docKey));

  const existing = new Map<string, ExistingVecRow>();
  for (const r of db.query<ExistingVecRow, []>("SELECT doc_key, content_hash, model, dim FROM doc_vectors").all()) {
    existing.set(r.doc_key, r);
  }

  const orphanKeys: string[] = [];
  for (const key of existing.keys()) {
    if (!candidateKeys.has(key)) orphanKeys.push(key);
  }
  let removed = 0;
  if (orphanKeys.length > 0) {
    const delStmt = db.prepare("DELETE FROM doc_vectors WHERE doc_key = ?");
    db.transaction(() => {
      for (const key of orphanKeys) {
        delStmt.run(key);
        removed++;
      }
    })();
  }

  const toEmbed: CandidateDoc[] = [];
  let skipped = 0;
  for (const c of candidates) {
    const prev = existing.get(c.docKey);
    if (prev && prev.content_hash === c.contentHash) skipped++;
    else toEmbed.push(c);
  }

  const budgeted = toEmbed.slice(0, maxItems);
  let embedded = 0;
  let failed = 0;
  let model = "";
  let offlineReason: string | undefined;

  const upsertStmt = db.prepare(
    `INSERT INTO doc_vectors(doc_key, source_type, path, title, snippet, model, dim, vec, content_hash, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(doc_key) DO UPDATE SET
       source_type=excluded.source_type,
       path=excluded.path,
       title=excluded.title,
       snippet=excluded.snippet,
       model=excluded.model,
       dim=excluded.dim,
       vec=excluded.vec,
       content_hash=excluded.content_hash,
       updated_at=excluded.updated_at`,
  );

  for (let i = 0; i < budgeted.length; i += batchSize) {
    const batch = budgeted.slice(i, i + batchSize);
    const res = await embedTexts(
      batch.map((c) => c.embedText),
      opts,
    );
    if ("error" in res) {
      failed += batch.length;
      offlineReason = res.error;
      break;
    }
    model = res.model;
    const now = Date.now();
    db.transaction(() => {
      for (let j = 0; j < batch.length; j++) {
        const c = batch[j]!;
        const vec = res.vectors[j]!;
        upsertStmt.run(
          c.docKey,
          c.sourceType,
          c.path,
          c.title,
          c.snippet,
          res.model,
          vec.length,
          encodeVector(vec),
          c.contentHash,
          now,
        );
        embedded++;
      }
    })();
  }

  return {
    embedded,
    skipped,
    removed,
    failed,
    model,
    ...(offlineReason ? { offlineReason } : {}),
  };
}

const HYBRID_STOP = new Set([
  "the", "and", "for", "with", "how", "what", "where", "this", "that",
  "from", "into", "are", "does", "of", "to", "in", "on", "is", "at",
  "by", "an", "as", "or",
]);
const HANGUL_RE = /[\uAC00-\uD7A3\u1100-\u11FF\u3130-\u318F]/;

export function tokenizeHybridQuery(text: string): string[] {
  const expanded = `${text} ${text.replace(/([a-z0-9])([A-Z])/g, "$1 $2")}`;
  return [
    ...new Set(
      expanded
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .map((t) => t.replace(/"/g, ""))
        .filter((t) => (t.length >= 2 || HANGUL_RE.test(t)) && !HYBRID_STOP.has(t)),
    ),
  ];
}

export function buildHybridFtsQuery(text: string): string {
  return tokenizeHybridQuery(text)
    .map((t) => `"${t}"*`)
    .join(" OR ");
}

export interface HybridSearchOptions extends EmbedClientOptions, RerankClientOptions {
  limit?: number;
  globs?: readonly string[];
  rerank?: boolean;
  disableVector?: boolean;
  disableKg?: boolean;
}

export interface HybridHit {
  docKey: string;
  sourceType: "symbol" | "doc" | "wiki" | "kg";
  path: string;
  title: string;
  snippet: string;
  startLine?: number;
  endLine?: number;
  score: number;
  rrfScore: number;
  rerankScore?: number;
  channels: Array<"lexical" | "vector" | "kg">;
}

export interface HybridSearchResult {
  hits: HybridHit[];
  channelsUsed: {
    lexical: boolean;
    vector: boolean;
    kg: boolean;
    rerank: boolean;
  };
  degraded: boolean;
  offlineReason?: string;
}

interface InternalCandidate {
  docKey: string;
  sourceType: "symbol" | "doc" | "wiki" | "kg";
  path: string;
  title: string;
  snippet: string;
  startLine?: number;
  endLine?: number;
  rrfScore: number;
  rerankScore?: number;
  channels: Set<"lexical" | "vector" | "kg">;
}

interface LexNodeRow {
  id: number;
  path: string;
  kind: string;
  name: string;
  start_line: number;
  end_line: number;
}

interface LexChunkRow {
  id: number;
  path: string;
  lang: string;
  heading: string;
  text: string;
  start_line: number;
  end_line: number;
}

interface VecModelRow {
  model: string;
  dim: number;
  cnt: number;
}

interface VecRow {
  doc_key: string;
  source_type: string;
  path: string;
  title: string;
  snippet: string;
  vec: Uint8Array;
}

interface KgEntityLite {
  id: string;
  name: string;
  kind: string;
  summary: string;
  source_path: string;
}

interface KgRelEdge {
  src_id: string;
  dst_id: string;
  weight: number;
}

function normalizeSourceType(raw: string): "symbol" | "doc" | "wiki" | "kg" {
  if (raw === "symbol" || raw === "wiki" || raw === "kg") return raw;
  return "doc";
}

function addCandidate(
  map: Map<string, InternalCandidate>,
  channel: "lexical" | "vector" | "kg",
  rank: number,
  info: {
    docKey: string;
    sourceType: "symbol" | "doc" | "wiki" | "kg";
    path: string;
    title: string;
    snippet: string;
    startLine?: number;
    endLine?: number;
  },
): void {
  const contribution = 1 / (RRF_K + rank + 1);
  const existing = map.get(info.docKey);
  if (existing) {
    existing.rrfScore += contribution;
    existing.channels.add(channel);
    if (existing.startLine === undefined && info.startLine !== undefined) existing.startLine = info.startLine;
    if (existing.endLine === undefined && info.endLine !== undefined) existing.endLine = info.endLine;
    return;
  }
  map.set(info.docKey, {
    docKey: info.docKey,
    sourceType: info.sourceType,
    path: info.path,
    title: info.title,
    snippet: info.snippet,
    startLine: info.startLine,
    endLine: info.endLine,
    rrfScore: contribution,
    channels: new Set([channel]),
  });
}

function chunkList<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export async function hybridSearch(
  db: Database,
  query: string,
  opts: HybridSearchOptions = {},
): Promise<HybridSearchResult> {
  const safeLimit = Math.max(1, Math.min(50, Math.floor(Number.isFinite(opts.limit) ? (opts.limit as number) : 5)));
  const candidateLimit = Math.min(120, Math.max(20, safeLimit * 6));
  const globs = opts.globs;
  const map = new Map<string, InternalCandidate>();
  const channelsUsed = { lexical: false, vector: false, kg: false, rerank: false };
  let degraded = false;
  let offlineReason: string | undefined;

  const trimmed = query.trim();
  if (!trimmed) {
    return { hits: [], channelsUsed, degraded };
  }

  // 1. Lexical FTS5 BM25 channel (Unicode/Hangul + 2-char tokens)
  const ftsQ = buildHybridFtsQuery(trimmed);
  const topSeedPaths = new Set<string>();
  const topSeedNames = new Set<string>();
  if (ftsQ) {
    const fetchLimit = globs && globs.length > 0 ? Math.min(200, candidateLimit * 3) : candidateLimit;
    try {
      if (tableExists(db, "code_nodes_fts")) {
        const symRows = db
          .query<LexNodeRow, [string, number]>(
            `SELECT n.id, f.path, n.kind, n.name, n.start_line, n.end_line
             FROM code_nodes_fts x
             JOIN code_nodes n ON n.id = x.rowid
             JOIN code_files f ON f.id = n.file_id
             WHERE code_nodes_fts MATCH ?
             ORDER BY bm25(code_nodes_fts)
             LIMIT ?`,
          )
          .all(ftsQ, fetchLimit)
          .filter((r) => matchGlobs(r.path, globs))
          .slice(0, candidateLimit);
        symRows.forEach((r, rank) => {
          channelsUsed.lexical = true;
          if (rank < 8) {
            topSeedPaths.add(r.path);
            topSeedNames.add(r.name);
          }
          addCandidate(map, "lexical", rank, {
            docKey: `symbol:${r.id}`,
            sourceType: "symbol",
            path: r.path,
            title: `${r.kind} ${r.name}`,
            snippet: `${r.kind} ${r.name} (${r.path}:${r.start_line}-${r.end_line})`,
            startLine: r.start_line,
            endLine: r.end_line,
          });
        });
      }
      if (tableExists(db, "code_chunks_fts")) {
        const docRows = db
          .query<LexChunkRow, [string, number]>(
            `SELECT c.id, f.path, f.lang, c.heading, c.text, c.start_line, c.end_line
             FROM code_chunks_fts x
             JOIN code_chunks c ON c.id = x.rowid
             JOIN code_files f ON f.id = c.file_id
             WHERE code_chunks_fts MATCH ?
             ORDER BY bm25(code_chunks_fts)
             LIMIT ?`,
          )
          .all(ftsQ, fetchLimit)
          .filter((r) => matchGlobs(r.path, globs))
          .slice(0, candidateLimit);
        docRows.forEach((r, rank) => {
          channelsUsed.lexical = true;
          if (rank < 8) topSeedPaths.add(r.path);
          addCandidate(map, "lexical", rank, {
            docKey: `chunk:${r.id}`,
            sourceType: r.lang === "wiki" ? "wiki" : "doc",
            path: r.path,
            title: r.heading,
            snippet: r.text.slice(0, 600),
            startLine: r.start_line,
            endLine: r.end_line,
          });
        });
      }
    } catch {
      /* keep going with remaining channels */
    }
  }

  // 2. Dense vector cosine channel (only when doc_vectors exist & endpoint responds for matching model/dim)
  if (!opts.disableVector && tableExists(db, "doc_vectors")) {
    const modelInfo = db
      .query<VecModelRow, []>("SELECT model, dim, COUNT(*) AS cnt FROM doc_vectors GROUP BY model, dim ORDER BY cnt DESC LIMIT 1")
      .get();
    if (modelInfo && modelInfo.cnt > 0) {
      const embedRes = await embedTexts([trimmed], opts);
      if ("error" in embedRes) {
        degraded = true;
        offlineReason = embedRes.error;
      } else {
        const qVec = embedRes.vectors[0]!;
        const qModel = embedRes.model;
        const qDim = qVec.length;
        const vecRows = db
          .query<VecRow, [string, number]>(
            "SELECT doc_key, source_type, path, title, snippet, vec FROM doc_vectors WHERE model = ? AND dim = ?",
          )
          .all(qModel, qDim);
        if (vecRows.length > 0) {
          const scored: Array<{ row: VecRow; sim: number }> = [];
          for (const row of vecRows) {
            if (!matchGlobs(row.path, globs)) continue;
            const sim = cosineSimilarity(qVec, decodeVector(row.vec));
            if (sim > 0) scored.push({ row, sim });
          }
          scored.sort((a, b) => b.sim - a.sim || a.row.doc_key.localeCompare(b.row.doc_key));
          const topVec = scored.slice(0, candidateLimit);
          topVec.forEach((item, rank) => {
            channelsUsed.vector = true;
            if (rank < 8) {
              topSeedPaths.add(item.row.path);
              topSeedNames.add(item.row.title);
            }
            addCandidate(map, "vector", rank, {
              docKey: item.row.doc_key,
              sourceType: normalizeSourceType(item.row.source_type),
              path: item.row.path,
              title: item.row.title,
              snippet: item.row.snippet,
            });
          });
        }
      }
    }
  }

  // 3. KG 1-2 hop expansion channel
  if (!opts.disableKg && tableExists(db, "kg_entities") && tableExists(db, "kg_relations")) {
    const seedIds = new Set<string>();
    const entityById = new Map<string, KgEntityLite>();
    const seedKeyIds = [...map.keys()].filter((k) => k.startsWith("kg:")).map((k) => k.slice(3)).slice(0, 12);
    for (const batch of chunkList(seedKeyIds, 200)) {
      const ph = batch.map(() => "?").join(",");
      for (const e of db.query<KgEntityLite, string[]>(`SELECT id, name, kind, summary, source_path FROM kg_entities WHERE id IN (${ph})`).all(...batch)) {
        seedIds.add(e.id);
        entityById.set(e.id, e);
      }
    }
    const seedPathList = [...topSeedPaths].slice(0, 12);
    if (seedPathList.length > 0) {
      const ph = seedPathList.map(() => "?").join(",");
      for (const e of db.query<KgEntityLite, string[]>(`SELECT id, name, kind, summary, source_path FROM kg_entities WHERE source_path IN (${ph}) LIMIT 20`).all(...seedPathList)) {
        seedIds.add(e.id);
        entityById.set(e.id, e);
      }
    }
    const seedNameList = [...topSeedNames].slice(0, 12);
    if (seedNameList.length > 0) {
      const ph = seedNameList.map(() => "?").join(",");
      for (const e of db.query<KgEntityLite, string[]>(`SELECT id, name, kind, summary, source_path FROM kg_entities WHERE name IN (${ph}) LIMIT 20`).all(...seedNameList)) {
        seedIds.add(e.id);
        entityById.set(e.id, e);
      }
    }
    const qTokens = tokenizeHybridQuery(trimmed).slice(0, 6);
    if (qTokens.length > 0) {
      const clauses = qTokens.map(() => "(LOWER(name) LIKE ? OR LOWER(summary) LIKE ?)").join(" OR ");
      const params: string[] = [];
      for (const tok of qTokens) {
        const pat = `%${tok}%`;
        params.push(pat, pat);
      }
      for (const e of db.query<KgEntityLite, string[]>(`SELECT id, name, kind, summary, source_path FROM kg_entities WHERE ${clauses} LIMIT 12`).all(...params)) {
        seedIds.add(e.id);
        entityById.set(e.id, e);
      }
    }

    if (seedIds.size > 0) {
      const visited = new Set<string>(seedIds);
      const expandedScores = new Map<string, number>();
      let frontier = [...seedIds];
      for (let hop = 0; hop < 2 && frontier.length > 0 && visited.size < 60; hop++) {
        const hopWeight = hop === 0 ? 1.0 : 0.6;
        const nextFrontier: string[] = [];
        for (const batch of chunkList(frontier, 200)) {
          const ph = batch.map(() => "?").join(",");
          const edges = db
            .query<KgRelEdge, string[]>(
              `SELECT src_id, dst_id, weight FROM kg_relations WHERE src_id IN (${ph}) OR dst_id IN (${ph})`,
            )
            .all(...batch, ...batch);
          for (const edge of edges) {
            const neighbors = [edge.src_id, edge.dst_id];
            for (const nid of neighbors) {
              if (!visited.has(nid) && visited.size < 60) {
                visited.add(nid);
                nextFrontier.push(nid);
                expandedScores.set(nid, (expandedScores.get(nid) ?? 0) + (edge.weight || 1) * hopWeight);
              } else if (seedIds.has(nid)) {
                expandedScores.set(nid, (expandedScores.get(nid) ?? 0) + (edge.weight || 1) * hopWeight);
              }
            }
          }
        }
        frontier = nextFrontier;
      }

      const missingIds = [...visited].filter((id) => !entityById.has(id));
      for (const batch of chunkList(missingIds, 200)) {
        const ph = batch.map(() => "?").join(",");
        for (const e of db.query<KgEntityLite, string[]>(`SELECT id, name, kind, summary, source_path FROM kg_entities WHERE id IN (${ph})`).all(...batch)) {
          entityById.set(e.id, e);
        }
      }

      const kgRanked = [...visited]
        .map((id) => ({ entity: entityById.get(id), score: (seedIds.has(id) ? 1.5 : 0) + (expandedScores.get(id) ?? 0) }))
        .filter((x): x is { entity: KgEntityLite; score: number } => Boolean(x.entity) && matchGlobs(x.entity!.source_path, globs))
        .sort((a, b) => b.score - a.score || a.entity.id.localeCompare(b.entity.id))
        .slice(0, candidateLimit);

      kgRanked.forEach((item, rank) => {
        channelsUsed.kg = true;
        addCandidate(map, "kg", rank, {
          docKey: `kg:${item.entity.id}`,
          sourceType: "kg",
          path: item.entity.source_path,
          title: item.entity.name,
          snippet: item.entity.summary.slice(0, 600),
        });
      });
    }
  }

  const candidates = [...map.values()].sort(
    (a, b) => b.rrfScore - a.rrfScore || a.docKey.localeCompare(b.docKey),
  );

  // 4. Optional top-K rerank via bge-reranker-v2-m3
  const wantRerank = opts.rerank !== false;
  if (wantRerank && candidates.length > 0) {
    const topK = Math.min(candidates.length, Math.max(safeLimit * 3, 20));
    const slice = candidates.slice(0, topK);
    const docs = slice.map((c) => `${c.title}\n${c.path}\n${c.snippet}`);
    const rerankRes = await rerankTexts(trimmed, docs, opts);
    if ("error" in rerankRes) {
      degraded = true;
      offlineReason = offlineReason ?? rerankRes.error;
    } else if (rerankRes.scores.length > 0) {
      for (const s of rerankRes.scores) {
        const target = slice[s.index];
        if (target) target.rerankScore = s.relevanceScore;
      }
      slice.sort((a, b) => {
        const sa = a.rerankScore ?? -Infinity;
        const sb = b.rerankScore ?? -Infinity;
        if (sa !== sb) return sb - sa;
        return b.rrfScore - a.rrfScore || a.docKey.localeCompare(b.docKey);
      });
      candidates.splice(0, topK, ...slice);
      channelsUsed.rerank = true;
    }
  }

  const hits: HybridHit[] = candidates.slice(0, safeLimit).map((c) => ({
    docKey: c.docKey,
    sourceType: c.sourceType,
    path: c.path,
    title: c.title,
    snippet: c.snippet,
    ...(c.startLine !== undefined ? { startLine: c.startLine } : {}),
    ...(c.endLine !== undefined ? { endLine: c.endLine } : {}),
    score: c.rerankScore ?? c.rrfScore,
    rrfScore: c.rrfScore,
    ...(c.rerankScore !== undefined ? { rerankScore: c.rerankScore } : {}),
    channels: [...c.channels],
  }));

  return {
    hits,
    channelsUsed,
    degraded,
    ...(offlineReason ? { offlineReason } : {}),
  };
}
