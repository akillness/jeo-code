import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, normalize, relative } from "node:path";
import { tokenizeHybridQuery } from "./hybrid.ts";

export interface BuildKgOptions {
  maxCodeHubs?: number;
  rebuild?: boolean;
}

export interface KgBuildStats {
  entities: number;
  relations: number;
  communities: number;
  removed: number;
  ms: number;
}

export interface KgEntity {
  id: string;
  name: string;
  kind: string;
  summary: string;
  sourcePath: string;
  ontologyType: string | null;
  communityId: number | null;
  confidence: number;
}

export interface KgRelation {
  srcId: string;
  dstId: string;
  relType: string;
  weight: number;
  sourcePath: string;
}

export interface KgCommunity {
  id: number;
  label: string;
  summary: string;
  nodeCount: number;
}

export interface KgQueryResult {
  seeds: KgEntity[];
  entities: KgEntity[];
  relations: KgRelation[];
  communities: KgCommunity[];
}

export interface KgStats {
  entities: number;
  relations: number;
  communities: number;
}

interface DraftEntity {
  id: string;
  name: string;
  kind: string;
  summary: string;
  sourcePath: string;
  ontologyType: string | null;
  confidence: number;
}

interface PendingRelation {
  srcId: string;
  srcPath: string;
  target: string;
  relType: string;
  weight: number;
}

interface ParsedFrontmatter {
  title?: string;
  summary?: string;
  ontologyType?: string;
  tags: string[];
  links: string[];
  body: string;
}

const MAX_SUMMARY_CHARS = 300;
const MAX_COMMUNITY_SUMMARY_CHARS = 400;
const MAX_COMMUNITY_ITERS = 12;

function toPosix(p: string): string {
  return p.replaceAll("\\", "/");
}

function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\p{L}]+/gu, "-")
    .replace(/^-+|-+$/g, "") || "item";
}

function compactText(text: string, maxLen = MAX_SUMMARY_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= maxLen) return flat;
  return flat.slice(0, Math.max(0, maxLen - 3)).trimEnd() + "...";
}

function stripQuotes(s: string): string {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function parseInlineYamlList(raw: string): string[] {
  const t = raw.trim();
  if (t.startsWith("[") && t.endsWith("]")) {
    return t
      .slice(1, -1)
      .split(",")
      .map((item) => stripQuotes(item))
      .filter(Boolean);
  }
  const single = stripQuotes(t);
  return single ? [single] : [];
}

function parseFrontmatter(text: string): ParsedFrontmatter {
  const out: ParsedFrontmatter = { tags: [], links: [], body: text };
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return out;
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx === -1) return out;
  const fm = normalized.slice(4, endIdx);
  const afterFence = normalized.indexOf("\n", endIdx + 4);
  out.body = afterFence === -1 ? "" : normalized.slice(afterFence + 1);

  const lines = fm.split("\n");
  let activeList: "tags" | "links" | null = null;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (activeList && /^-\s+/.test(trimmed)) {
      const val = stripQuotes(trimmed.replace(/^-\s+/, ""));
      if (val) out[activeList].push(val);
      continue;
    }
    activeList = null;
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    const val = kv[2] ?? "";
    if (key === "title") out.title = stripQuotes(val);
    else if (key === "summary" || key === "description") out.summary = stripQuotes(val);
    else if (key === "ontology_type" || key === "type" || key === "kind") {
      if (!out.ontologyType || key === "ontology_type") out.ontologyType = stripQuotes(val);
    } else if (key === "tags") {
      if (!val.trim()) activeList = "tags";
      else out.tags.push(...parseInlineYamlList(val));
    } else if (key === "links" || key === "related" || key === "see_also") {
      if (!val.trim()) activeList = "links";
      else out.links.push(...parseInlineYamlList(val));
    }
  }
  return out;
}

function extractBodySummary(body: string, fallback: string): string {
  const lines = body.split("\n");
  let inFence = false;
  const picked: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (/^(```|~~~)/.test(t)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !t || t.startsWith("#") || t.startsWith("---")) continue;
    picked.push(t);
    if (picked.join(" ").length >= MAX_SUMMARY_CHARS) break;
  }
  return compactText(picked.join(" ") || fallback);
}

function extractFirstHeading(body: string): string | undefined {
  let inFence = false;
  for (const line of body.split("\n")) {
    const t = line.trim();
    if (/^(```|~~~)/.test(t)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^#{1,3}\s+(.+)$/.exec(t);
    if (m) return m[1]!.trim();
  }
  return undefined;
}

function extractMarkdownLinks(body: string): { wikiLinks: string[]; mdLinks: string[]; codeRefs: string[] } {
  const wikiLinks: string[] = [];
  const mdLinks: string[] = [];
  const codeRefs: string[] = [];
  const seenWiki = new Set<string>();
  const seenMd = new Set<string>();
  const seenCode = new Set<string>();

  for (const m of body.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g)) {
    const target = m[1]?.trim();
    if (target && !seenWiki.has(target)) {
      seenWiki.add(target);
      wikiLinks.push(target);
    }
  }
  for (const m of body.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const rawTarget = m[1]?.trim();
    if (!rawTarget) continue;
    if (/^(https?:|mailto:|data:|#)/i.test(rawTarget)) continue;
    const clean = rawTarget.split("#")[0]?.trim();
    if (clean && !seenMd.has(clean)) {
      seenMd.add(clean);
      mdLinks.push(clean);
    }
  }
  for (const m of body.matchAll(/`([A-Za-z_][A-Za-z0-9_]{2,})`/g)) {
    const sym = m[1];
    if (sym && !seenCode.has(sym) && seenCode.size < 16) {
      seenCode.add(sym);
      codeRefs.push(sym);
    }
  }
  return { wikiLinks, mdLinks, codeRefs };
}

function collectMemoryFiles(dir: string, out: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) collectMemoryFiles(full, out);
    else if (e.isFile() && /\.(md|mdx)$/i.test(e.name)) out.push(full);
  }
  return out;
}

interface HubRow {
  id: number;
  name: string;
  kind: string;
  path: string;
  start_line: number;
  end_line: number;
  exported: number;
  in_deg: number;
  out_deg: number;
}

interface CodeEdgeJoinRow {
  src_node_id: number;
  dst_node_id: number;
  kind: string;
}

interface MdFileRow {
  id: number;
  path: string;
  lang: string;
}

interface MdChunkRow {
  file_id: number;
  text: string;
}

function runLabelPropagation(
  entityIds: readonly string[],
  edges: readonly { srcId: string; dstId: string; weight: number }[],
): { assignments: Map<string, number>; groups: Map<number, string[]> } {
  const sortedIds = [...entityIds].sort();
  const idxOf = new Map<string, number>();
  sortedIds.forEach((id, i) => idxOf.set(id, i));

  const adj: Array<Map<number, number>> = sortedIds.map(() => new Map<number, number>());
  for (const e of edges) {
    const a = idxOf.get(e.srcId);
    const b = idxOf.get(e.dstId);
    if (a === undefined || b === undefined || a === b) continue;
    const w = e.weight > 0 ? e.weight : 1;
    adj[a]!.set(b, (adj[a]!.get(b) ?? 0) + w);
    adj[b]!.set(a, (adj[b]!.get(a) ?? 0) + w);
  }

  const labels = sortedIds.map((_, i) => i);
  for (let iter = 0; iter < MAX_COMMUNITY_ITERS; iter++) {
    let changed = false;
    for (let i = 0; i < sortedIds.length; i++) {
      const neighbors = adj[i]!;
      if (neighbors.size === 0) continue;
      const weights = new Map<number, number>();
      for (const [nb, w] of neighbors) {
        const lbl = labels[nb]!;
        weights.set(lbl, (weights.get(lbl) ?? 0) + w);
      }
      let bestLabel = labels[i]!;
      let bestWeight = -1;
      for (const [lbl, w] of weights) {
        if (w > bestWeight || (w === bestWeight && lbl < bestLabel)) {
          bestWeight = w;
          bestLabel = lbl;
        }
      }
      if (bestLabel !== labels[i]) {
        labels[i] = bestLabel;
        changed = true;
      }
    }
    if (!changed) break;
  }

  const rawGroups = new Map<number, string[]>();
  sortedIds.forEach((id, i) => {
    const lbl = labels[i]!;
    let list = rawGroups.get(lbl);
    if (!list) {
      list = [];
      rawGroups.set(lbl, list);
    }
    list.push(id);
  });

  const orderedGroups = [...rawGroups.entries()].sort(
    (a, b) => b[1].length - a[1].length || a[0] - b[0],
  );
  const assignments = new Map<string, number>();
  const groups = new Map<number, string[]>();
  orderedGroups.forEach(([, ids], idx) => {
    const cid = idx + 1;
    groups.set(cid, ids);
    for (const id of ids) assignments.set(id, cid);
  });

  return { assignments, groups };
}

export function buildKnowledgeGraph(
  db: Database,
  repoRoot: string,
  opts: BuildKgOptions = {},
): KgBuildStats {
  const t0 = performance.now();
  const maxCodeHubs = Math.max(10, Math.min(2_000, Math.floor(opts.maxCodeHubs ?? 250)));
  const now = Date.now();

  if (opts.rebuild) {
    db.exec("DELETE FROM kg_relations; DELETE FROM kg_entities; DELETE FROM kg_communities;");
  }

  const entities = new Map<string, DraftEntity>();
  const resolvedRelations = new Map<string, { srcId: string; dstId: string; relType: string; weight: number; sourcePath: string }>();
  const pending: PendingRelation[] = [];
  const activeSourcePaths = new Set<string>();
  const pathToEntityId = new Map<string, string>();
  const stemToEntityId = new Map<string, string>();
  const nameToEntityId = new Map<string, string>();
  const codeNameToEntityIds = new Map<string, string[]>();

  const registerLookup = (e: DraftEntity) => {
    pathToEntityId.set(toPosix(e.sourcePath).toLowerCase(), e.id);
    const stem = basename(e.sourcePath, extname(e.sourcePath)).toLowerCase();
    if (stem && !stemToEntityId.has(stem)) stemToEntityId.set(stem, e.id);
    const nm = e.name.toLowerCase();
    if (nm && !nameToEntityId.has(nm)) nameToEntityId.set(nm, e.id);
  };

  const addRel = (srcId: string, dstId: string, relType: string, sourcePath: string, weight = 1.0) => {
    if (!srcId || !dstId || srcId === dstId) return;
    const key = `${srcId}|${dstId}|${relType}`;
    const existing = resolvedRelations.get(key);
    if (existing) {
      existing.weight = Math.max(existing.weight, weight);
      return;
    }
    resolvedRelations.set(key, { srcId, dstId, relType, weight, sourcePath });
  };

  // 1. Code hubs from code_nodes / code_edges
  const codeNodeIdToEntityId = new Map<number, string>();
  const hubs = db
    .query<HubRow, [number]>(
      `SELECT n.id, n.name, n.kind, f.path, n.start_line, n.end_line, n.exported,
              (SELECT COUNT(*) FROM code_edges e WHERE e.dst_id = n.id) AS in_deg,
              (SELECT COUNT(*) FROM code_edges e WHERE e.src_id = n.id) AS out_deg
       FROM code_nodes n
       JOIN code_files f ON f.id = n.file_id
       WHERE n.kind <> 'module'
       ORDER BY (in_deg + out_deg) DESC, n.exported DESC, n.id ASC
       LIMIT ?`,
    )
    .all(maxCodeHubs);

  for (const h of hubs) {
    const posix = toPosix(h.path);
    const eid = `code:${posix}:${h.name}:${h.kind}`;
    const draft: DraftEntity = {
      id: eid,
      name: h.name,
      kind: h.kind,
      summary: compactText(`${h.kind} ${h.name} in ${posix}:${h.start_line}-${h.end_line} (in=${h.in_deg}, out=${h.out_deg})`),
      sourcePath: posix,
      ontologyType: `code:${h.kind}`,
      confidence: 1.0,
    };
    entities.set(eid, draft);
    activeSourcePaths.add(posix);
    codeNodeIdToEntityId.set(h.id, eid);
    const list = codeNameToEntityIds.get(h.name) ?? [];
    list.push(eid);
    codeNameToEntityIds.set(h.name, list);
  }

  if (codeNodeIdToEntityId.size > 0) {
    const edges = db
      .query<CodeEdgeJoinRow, []>("SELECT src_id AS src_node_id, dst_id AS dst_node_id, kind FROM code_edges")
      .all();
    for (const edge of edges) {
      const srcEid = codeNodeIdToEntityId.get(edge.src_node_id);
      const dstEid = codeNodeIdToEntityId.get(edge.dst_node_id);
      if (srcEid && dstEid) {
        const srcEnt = entities.get(srcEid)!;
        addRel(srcEid, dstEid, edge.kind, srcEnt.sourcePath, 1.0);
      }
    }
  }

  // Helper to ingest a markdown note (OKF or doc/wiki)
  const okfPaths = new Set<string>();
  const ingestMarkdownNote = (relPath: string, text: string, kind: "concept" | "wiki" | "doc", idPrefix: string) => {
    const posix = toPosix(relPath);
    const fm = parseFrontmatter(text);
    const stem = basename(posix, extname(posix));
    const title = fm.title || extractFirstHeading(fm.body) || stem;
    const summary = fm.summary ? compactText(fm.summary) : extractBodySummary(fm.body, title);
    const eid = `${idPrefix}:${posix}`;
    const defaultOntology = kind === "concept" ? "okf:concept" : kind === "wiki" ? "wiki:note" : "doc:note";
    const draft: DraftEntity = {
      id: eid,
      name: title,
      kind,
      summary,
      sourcePath: posix,
      ontologyType: fm.ontologyType || defaultOntology,
      confidence: kind === "concept" ? 1.0 : 0.9,
    };
    entities.set(eid, draft);
    activeSourcePaths.add(posix);
    registerLookup(draft);

    const { wikiLinks, mdLinks, codeRefs } = extractMarkdownLinks(fm.body);
    for (const link of fm.links) {
      pending.push({ srcId: eid, srcPath: posix, target: link, relType: "links_to", weight: 1.0 });
    }
    for (const link of wikiLinks) {
      pending.push({ srcId: eid, srcPath: posix, target: link, relType: "wikilink", weight: 0.9 });
    }
    for (const link of mdLinks) {
      pending.push({ srcId: eid, srcPath: posix, target: link, relType: "references", weight: 0.85 });
    }
    for (const tag of fm.tags) {
      const cleanTag = tag.trim();
      if (!cleanTag) continue;
      const tagId = `tag:${slugify(cleanTag)}`;
      if (!entities.has(tagId)) {
        entities.set(tagId, {
          id: tagId,
          name: cleanTag,
          kind: "tag",
          summary: `Tag: ${cleanTag}`,
          sourcePath: posix,
          ontologyType: "taxonomy:tag",
          confidence: 0.8,
        });
      }
      addRel(eid, tagId, "tagged_with", posix, 0.5);
    }
    for (const sym of codeRefs) {
      const matches = codeNameToEntityIds.get(sym);
      if (matches && matches.length > 0 && matches.length <= 3) {
        for (const dstEid of matches) {
          addRel(eid, dstEid, "mentions", posix, 0.75);
        }
      }
    }
  };

  // 2. OKF concepts from .jeo/memory/**/*.md
  const memoryDir = join(repoRoot, ".jeo", "memory");
  if (existsSync(memoryDir)) {
    for (const abs of collectMemoryFiles(memoryDir)) {
      let text: string;
      try {
        text = readFileSync(abs, "utf8");
      } catch {
        continue;
      }
      const rel = toPosix(relative(repoRoot, abs));
      okfPaths.add(rel);
      ingestMarkdownNote(rel, text, "concept", "okf");
    }
  }

  // 3. Curated Markdown / wiki notes from code_files + code_chunks
  const mdFiles = db
    .query<MdFileRow, []>("SELECT id, path, lang FROM code_files WHERE lang IN ('markdown','wiki') ORDER BY path")
    .all();
  const chunksByFile = new Map<number, string[]>();
  if (mdFiles.length > 0) {
    const chunkRows = db
      .query<MdChunkRow, []>(
        `SELECT c.file_id, c.text
         FROM code_chunks c
         JOIN code_files f ON f.id = c.file_id
         WHERE f.lang IN ('markdown','wiki')
         ORDER BY c.file_id, c.start_line`,
      )
      .all();
    for (const c of chunkRows) {
      let list = chunksByFile.get(c.file_id);
      if (!list) {
        list = [];
        chunksByFile.set(c.file_id, list);
      }
      list.push(c.text);
    }
  }

  for (const f of mdFiles) {
    const posix = toPosix(f.path);
    if (okfPaths.has(posix)) continue;
    let text = "";
    if (!posix.startsWith("@wiki/")) {
      const abs = join(repoRoot, posix);
      try {
        if (existsSync(abs)) text = readFileSync(abs, "utf8");
      } catch {}
    }
    if (!text) text = (chunksByFile.get(f.id) ?? []).join("\n");
    if (!text.trim()) continue;
    ingestMarkdownNote(posix, text, f.lang === "wiki" ? "wiki" : "doc", f.lang === "wiki" ? "wiki" : "doc");
  }

  // Pass 2: resolve pending frontmatter/markdown/wikilinks
  const resolveTarget = (srcPath: string, rawTarget: string): string => {
    const clean = rawTarget.replace(/^\[\[|\]\]$/g, "").trim();
    const withoutAlias = clean.split("|")[0]!.split("#")[0]!.trim();
    if (!withoutAlias) return "";
    // Direct entity ID match
    if (entities.has(withoutAlias)) return withoutAlias;
    // Relative path match
    const relCandidate = toPosix(normalize(join(dirname(srcPath), withoutAlias))).toLowerCase();
    for (const cand of [relCandidate, `${relCandidate}.md`, toPosix(withoutAlias).toLowerCase(), `${toPosix(withoutAlias).toLowerCase()}.md`]) {
      const hit = pathToEntityId.get(cand);
      if (hit) return hit;
    }
    // Stem match
    const stem = basename(withoutAlias, extname(withoutAlias)).toLowerCase();
    const byStem = stemToEntityId.get(stem);
    if (byStem) return byStem;
    // Name match
    const byName = nameToEntityId.get(withoutAlias.toLowerCase());
    if (byName) return byName;
    // Code symbol match
    const codeMatches = codeNameToEntityIds.get(withoutAlias);
    if (codeMatches && codeMatches.length === 1) return codeMatches[0]!;
    // Create lightweight stub so relation remains traversable and cleans up with sourcePath
    const stubId = `ref:${slugify(withoutAlias)}`;
    if (!entities.has(stubId)) {
      entities.set(stubId, {
        id: stubId,
        name: withoutAlias,
        kind: "reference",
        summary: `Referenced concept: ${withoutAlias}`,
        sourcePath: srcPath,
        ontologyType: "ref:concept",
        confidence: 0.5,
      });
    }
    return stubId;
  };

  for (const p of pending) {
    const dstId = resolveTarget(p.srcPath, p.target);
    if (dstId) addRel(p.srcId, dstId, p.relType, p.srcPath, p.weight);
  }

  // Label-propagation community detection
  const entityIdList = [...entities.keys()];
  const relList = [...resolvedRelations.values()];
  const { assignments, groups } = runLabelPropagation(entityIdList, relList);

  // Degree map for picking top representative labels per community
  const degree = new Map<string, number>();
  for (const r of relList) {
    degree.set(r.srcId, (degree.get(r.srcId) ?? 0) + 1);
    degree.set(r.dstId, (degree.get(r.dstId) ?? 0) + 1);
  }

  // Persist atomically and remove stale source_path rows
  let removed = 0;
  db.transaction(() => {
    const existingEntities = db.query<{ id: string; source_path: string }, []>("SELECT id, source_path FROM kg_entities").all();
    const delEntity = db.prepare("DELETE FROM kg_entities WHERE id = ?");
    for (const row of existingEntities) {
      if (!entities.has(row.id) || !activeSourcePaths.has(row.source_path)) {
        delEntity.run(row.id);
        removed++;
      }
    }

    const existingRels = db.query<{ src_id: string; dst_id: string; rel_type: string; source_path: string }, []>(
      "SELECT src_id, dst_id, rel_type, source_path FROM kg_relations",
    ).all();
    const delRel = db.prepare("DELETE FROM kg_relations WHERE src_id = ? AND dst_id = ? AND rel_type = ?");
    for (const r of existingRels) {
      const k = `${r.src_id}|${r.dst_id}|${r.rel_type}`;
      if (!resolvedRelations.has(k) || !activeSourcePaths.has(r.source_path)) {
        delRel.run(r.src_id, r.dst_id, r.rel_type);
      }
    }

    const upsertEntity = db.prepare(
      `INSERT INTO kg_entities(id, name, kind, summary, source_path, ontology_type, community_id, confidence, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET
         name=excluded.name,
         kind=excluded.kind,
         summary=excluded.summary,
         source_path=excluded.source_path,
         ontology_type=excluded.ontology_type,
         community_id=excluded.community_id,
         confidence=excluded.confidence,
         updated_at=excluded.updated_at`,
    );
    for (const e of entities.values()) {
      upsertEntity.run(
        e.id,
        e.name,
        e.kind,
        e.summary,
        e.sourcePath,
        e.ontologyType,
        assignments.get(e.id) ?? null,
        e.confidence,
        now,
      );
    }

    const upsertRel = db.prepare(
      `INSERT INTO kg_relations(src_id, dst_id, rel_type, weight, source_path)
       VALUES (?,?,?,?,?)
       ON CONFLICT(src_id, dst_id, rel_type) DO UPDATE SET
         weight=excluded.weight,
         source_path=excluded.source_path`,
    );
    for (const r of relList) {
      upsertRel.run(r.srcId, r.dstId, r.relType, r.weight, r.sourcePath);
    }

    db.exec("DELETE FROM kg_communities");
    const insComm = db.prepare(
      "INSERT INTO kg_communities(id, label, summary, node_count, updated_at) VALUES (?,?,?,?,?)",
    );
    for (const [cid, memberIds] of groups) {
      const members = memberIds
        .map((id) => entities.get(id)!)
        .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) || a.name.localeCompare(b.name));
      const topNames = members.slice(0, 6).map((m) => m.name);
      const rawLabel = topNames.slice(0, 2).join(" / ") || `Community ${cid}`;
      const label = compactText(rawLabel, 80);
      const summary = compactText(
        `Community #${cid} (${members.length} nodes): ${topNames.join(", ")}`,
        MAX_COMMUNITY_SUMMARY_CHARS,
      );
      insComm.run(cid, label, summary, members.length, now);
    }
  })();

  return {
    entities: entities.size,
    relations: relList.length,
    communities: groups.size,
    removed,
    ms: +(performance.now() - t0).toFixed(1),
  };
}

interface KgEntityDbRow {
  id: string;
  name: string;
  kind: string;
  summary: string;
  source_path: string;
  ontology_type: string | null;
  community_id: number | null;
  confidence: number;
}

interface KgRelDbRow {
  src_id: string;
  dst_id: string;
  rel_type: string;
  weight: number;
  source_path: string;
}

interface KgCommDbRow {
  id: number;
  label: string;
  summary: string;
  node_count: number;
}

const mapEntity = (r: KgEntityDbRow): KgEntity => ({
  id: r.id,
  name: r.name,
  kind: r.kind,
  summary: r.summary,
  sourcePath: r.source_path,
  ontologyType: r.ontology_type,
  communityId: r.community_id,
  confidence: r.confidence,
});

const mapRelation = (r: KgRelDbRow): KgRelation => ({
  srcId: r.src_id,
  dstId: r.dst_id,
  relType: r.rel_type,
  weight: r.weight,
  sourcePath: r.source_path,
});

const mapCommunity = (r: KgCommDbRow): KgCommunity => ({
  id: r.id,
  label: r.label,
  summary: r.summary,
  nodeCount: r.node_count,
});

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function queryKnowledgeGraph(
  db: Database,
  query: string,
  opts: { hops?: number; limit?: number } = {},
): KgQueryResult {
  const hops = Math.max(0, Math.min(2, Math.floor(opts.hops ?? 2)));
  const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 15)));
  const trimmed = query.trim();
  if (!trimmed) return { seeds: [], entities: [], relations: [], communities: [] };

  const tokens = tokenizeHybridQuery(trimmed);
  const lowerQ = trimmed.toLowerCase();
  const terms = tokens.length > 0 ? tokens : [lowerQ];
  const clauses = terms.map(() => "(LOWER(name) LIKE ? OR LOWER(id) LIKE ? OR LOWER(summary) LIKE ? OR LOWER(COALESCE(ontology_type,'')) LIKE ?)").join(" OR ");
  const params: string[] = [];
  for (const t of terms) {
    const pat = `%${t}%`;
    params.push(pat, pat, pat, pat);
  }

  const matchedRows = db
    .query<KgEntityDbRow, string[]>(
      `SELECT id, name, kind, summary, source_path, ontology_type, community_id, confidence
       FROM kg_entities
       WHERE ${clauses}
       LIMIT 100`,
    )
    .all(...params);

  const scoredSeeds = matchedRows
    .map((r) => {
      const nameL = r.name.toLowerCase();
      const hay = `${nameL} ${r.id.toLowerCase()} ${r.summary.toLowerCase()} ${(r.ontology_type ?? "").toLowerCase()}`;
      let score = 0;
      if (nameL === lowerQ) score += 20;
      else if (nameL.includes(lowerQ)) score += 10;
      for (const t of terms) {
        if (nameL.includes(t)) score += 4;
        else if (hay.includes(t)) score += 1;
      }
      score += r.confidence * 0.5;
      return { entity: mapEntity(r), score };
    })
    .sort((a, b) => b.score - a.score || a.entity.id.localeCompare(b.entity.id))
    .slice(0, limit);

  const seeds = scoredSeeds.map((s) => s.entity);
  const entityMap = new Map<string, KgEntity>();
  for (const s of seeds) entityMap.set(s.id, s);

  const relMap = new Map<string, KgRelation>();
  const maxTotal = Math.min(200, limit * 4);
  let frontier = seeds.map((s) => s.id);
  const visited = new Set<string>(frontier);

  for (let h = 0; h < hops && frontier.length > 0 && visited.size < maxTotal; h++) {
    const nextFrontier: string[] = [];
    for (const batch of chunkArray(frontier, 200)) {
      const ph = batch.map(() => "?").join(",");
      const edges = db
        .query<KgRelDbRow, string[]>(
          `SELECT src_id, dst_id, rel_type, weight, source_path
           FROM kg_relations
           WHERE src_id IN (${ph}) OR dst_id IN (${ph})`,
        )
        .all(...batch, ...batch);
      for (const edge of edges) {
        const key = `${edge.src_id}|${edge.dst_id}|${edge.rel_type}`;
        relMap.set(key, mapRelation(edge));
        for (const nid of [edge.src_id, edge.dst_id]) {
          if (!visited.has(nid) && visited.size < maxTotal) {
            visited.add(nid);
            nextFrontier.push(nid);
          }
        }
      }
    }
    frontier = nextFrontier;
  }

  const missingIds = [...visited].filter((id) => !entityMap.has(id));
  for (const batch of chunkArray(missingIds, 200)) {
    const ph = batch.map(() => "?").join(",");
    for (const r of db
      .query<KgEntityDbRow, string[]>(
        `SELECT id, name, kind, summary, source_path, ontology_type, community_id, confidence
         FROM kg_entities WHERE id IN (${ph})`,
      )
      .all(...batch)) {
      entityMap.set(r.id, mapEntity(r));
    }
  }

  const entities = [...entityMap.values()].slice(0, maxTotal);
  const keptIds = new Set(entities.map((e) => e.id));
  const relations = [...relMap.values()].filter((r) => keptIds.has(r.srcId) && keptIds.has(r.dstId));

  const commIds = [...new Set(entities.map((e) => e.communityId).filter((c): c is number => c !== null))];
  const communities: KgCommunity[] = [];
  if (commIds.length > 0) {
    for (const batch of chunkArray(commIds, 200)) {
      const ph = batch.map(() => "?").join(",");
      for (const c of db
        .query<KgCommDbRow, number[]>(`SELECT id, label, summary, node_count FROM kg_communities WHERE id IN (${ph}) ORDER BY node_count DESC, id ASC`)
        .all(...batch)) {
        communities.push(mapCommunity(c));
      }
    }
  }

  return { seeds, entities, relations, communities };
}

export function listKgCommunities(db: Database, limit = 20): KgCommunity[] {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  return db
    .query<KgCommDbRow, [number]>(
      "SELECT id, label, summary, node_count FROM kg_communities ORDER BY node_count DESC, id ASC LIMIT ?",
    )
    .all(safeLimit)
    .map(mapCommunity);
}

export function getKgStats(db: Database): KgStats {
  const entities = (db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM kg_entities").get()?.c) ?? 0;
  const relations = (db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM kg_relations").get()?.c) ?? 0;
  const communities = (db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM kg_communities").get()?.c) ?? 0;
  return { entities, relations, communities };
}
