#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { Database } from "bun:sqlite";
import { openDb } from "./db.ts";
import { appendEpisodicTurn, getEpisodicStats, searchEpisodicTurns } from "./episodic.ts";
import { appendEvent } from "./events.ts";
import { hybridSearch, indexDocumentVectors, rerankTexts } from "./hybrid.ts";
import { indexDir } from "./indexer.ts";
import { indexExtDir, resolveExtDbPath } from "./indexer-ext.ts";
import { buildKnowledgeGraph, getKgStats, listKgCommunities, queryKnowledgeGraph } from "./kg.ts";
import { isUnsafeDbRoot, runMcpServer } from "./mcp.ts";
import { hasIndexedFiles } from "./query.ts";
import { multiImpact, multiSearch, multiStats, multiWhatCalls, multiWhereDefined, multiWhoCalls } from "./query-multi.ts";

const HELP = `jeo-mem <build|index|reindex|who-calls|what-calls|where-defined|impact|scope|query|search|status|stats|kg|vectors|episodic|mcp> [arg] [--root|--repo DIR] [--db FILE] [-g GLOB] [--limit N] [--depth N] [--strict] [--full] [--refresh] [--hybrid] [--lexical] [--rerank|--no-rerank] [--json]`;

function resolveDbPath(root: string, explicit?: string): string {
  if (explicit) return explicit;
  const dbDirFile = join(root, ".jeo", "db", "jeo.db");
  const memDirFile = join(root, ".jeo", "mem", "jeo.db");
  if (existsSync(dbDirFile)) return dbDirFile;
  if (existsSync(memDirFile)) return memDirFile;
  return dbDirFile;
}

export async function runCli(argv: string[], out: (s: string) => void = console.log): Promise<number> {
  const flags: Record<string, string> = {};
  const globs: string[] = [];
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--strict") flags.strict = "1";
    else if (a === "--full") flags.full = "1";
    else if (a === "--refresh") flags.refresh = "1";
    else if (a === "--json") flags.json = "1";
    else if (a === "--hybrid") flags.hybrid = "1";
    else if (a === "--lexical") flags.lexical = "1";
    else if (a === "--rerank") flags.rerank = "1";
    else if (a === "--no-rerank") flags.rerank = "0";
    else if (a === "-g" || a === "--glob") globs.push(argv[++i] ?? "");
    else if (a.startsWith("-g=")) globs.push(a.slice(3));
    else if (a.startsWith("--glob=")) globs.push(a.slice(7));
    else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else flags[a.slice(2)] = argv[++i] ?? "";
    }
    else pos.push(a);
  }
  const [cmd, ...rest] = pos;
  const arg = rest.join(" ");
  const explicitRepoOrRoot = flags.repo || flags.root;
  const root = resolve(explicitRepoOrRoot ?? ".");
  const dbPath = resolveDbPath(root, flags.db);
  const extDbPath = resolveExtDbPath(dbPath);
  const limit = Number(flags.limit ?? 5);
  const strict = flags.strict === "1";
  const depth = Number(flags.depth ?? 3);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return out(HELP), 0;

  if (cmd === "mcp") {
    await runMcpServer({
      defaultRoot: explicitRepoOrRoot ? root : undefined,
      explicitDb: flags.db,
    });
    return 0;
  }

  if (!flags.db && isUnsafeDbRoot(root) && !existsSync(dbPath)) {
    console.error(`Refusing to initialize .jeo/db/jeo.db at ${root}; pass --repo <project> or --db <file>`);
    return 1;
  }

  const sub = rest[0] ?? "";
  if ((cmd === "status" || cmd === "stats") && !existsSync(dbPath) && !existsSync(extDbPath) && dbPath !== ":memory:") {
    out(JSON.stringify({ repo: root, db: dbPath, exists: false, files: 0, nodes: 0, edges: 0, chunks: 0 }));
    return 0;
  }
  if (cmd === "kg" && sub === "stats" && !existsSync(dbPath) && dbPath !== ":memory:") {
    out(JSON.stringify({ repo: root, db: dbPath, exists: false, entities: 0, relations: 0, communities: 0 }));
    return 0;
  }
  if (cmd === "episodic" && sub === "stats" && !existsSync(dbPath) && dbPath !== ":memory:") {
    out(JSON.stringify({ repo: root, db: dbPath, exists: false, total: 0, undistilled: 0, distilled: 0, latestTs: null }));
    return 0;
  }

  const isBuildCmd = cmd === "build" || cmd === "index" || cmd === "reindex";
  const isWriteCmd =
    isBuildCmd ||
    (cmd === "kg" && sub === "build") ||
    cmd === "vectors" ||
    (cmd === "episodic" && sub === "append");
  const db = openDb(dbPath, isWriteCmd ? { readOnly: false } : undefined);
  let extDb: Database | null = null;
  const j = (o: unknown) => out(JSON.stringify(o));
  const emitRows = <T,>(rows: T[]) => {
    if (flags.json === "1") out(JSON.stringify(rows));
    else rows.forEach(j);
  };
  try {
    const shouldOpenExt = isBuildCmd || flags.refresh === "1" || existsSync(extDbPath);
    extDb = shouldOpenExt ? openDb(extDbPath, isBuildCmd || flags.refresh === "1" ? { readOnly: false } : undefined) : null;
    const dbs = extDb ? [db, extDb] : [db];
    const ensureIndexed = () => {
      if (flags.refresh !== "1") {
        const hasMain = hasIndexedFiles(db);
        const hasExt = extDb ? hasIndexedFiles(extDb) : false;
        if (hasMain || hasExt) return;
      }
      try { indexDir(db, root, { wikiRoot: flags["wiki-root"] || undefined }); } catch { /* best-effort incremental refresh */ }
      if (extDb) {
        try { indexExtDir(extDb, root); } catch { /* best-effort incremental refresh */ }
      }
    };
    const runLexicalSearch = async (queryText: string) => {
      const hits = multiSearch(dbs, queryText, limit, globs.length > 0 ? globs : undefined);
      if (flags.rerank === "1" && hits.length > 0) {
        const rr = await rerankTexts(queryText, hits.map((h) => `${h.label}\n${h.path}`));
        if (!("error" in rr) && rr.scores.length > 0) {
          const scoreMap = new Map<number, number>();
          for (const s of rr.scores) scoreMap.set(s.index, s.relevanceScore);
          return hits
            .map((h, i) => ({ h, score: scoreMap.get(i) ?? -Infinity }))
            .sort((a, b) => b.score - a.score)
            .map((x) => x.h);
        }
      }
      return hits;
    };
    switch (cmd) {
      case "build":
      case "index":
      case "reindex": {
        const rebuild = cmd === "reindex" || flags.full === "1";
        const s = indexDir(db, root, { rebuild, wikiRoot: flags["wiki-root"] || undefined });
        const extS = extDb ? indexExtDir(extDb, root, { rebuild }) : undefined;
        const eventsFile = join(root, ".jeo", "events.jsonl");
        appendEvent(eventsFile, "index_done", root, { ...s, db: dbPath, ...(extS ? { ext: extS, extDb: extDbPath } : {}) });
        j({ repo: root, db: dbPath, ...(extDb ? { extDb: extDbPath } : {}), ...s, ...multiStats(db, extDb), ...(extS ? { extIndexed: extS } : {}) });
        return 0;
      }
      case "who-calls":
        ensureIndexed();
        emitRows(multiWhoCalls(dbs, arg, { limit, strict }));
        return 0;
      case "what-calls":
        ensureIndexed();
        emitRows(multiWhatCalls(dbs, arg, { limit, strict }));
        return 0;
      case "where-defined":
        ensureIndexed();
        emitRows(multiWhereDefined(dbs, arg, limit));
        return 0;
      case "impact":
        ensureIndexed();
        j(multiImpact(dbs, arg, depth, limit * 4, strict));
        return 0;
      case "query":
      case "search":
        ensureIndexed();
        if (flags.hybrid === "1" && flags.lexical !== "1") {
          const res = await hybridSearch(db, arg, {
            limit,
            rerank: flags.rerank !== "0",
            globs: globs.length > 0 ? globs : undefined,
          });
          j(res);
        } else {
          emitRows(await runLexicalSearch(arg));
        }
        return 0;
      case "scope": {
        ensureIndexed();
        if (flags.hybrid === "1" && flags.lexical !== "1") {
          const res = await hybridSearch(db, arg, {
            limit,
            rerank: flags.rerank !== "0",
            globs: globs.length > 0 ? globs : undefined,
          });
          j({
            meta: {
              task: arg,
              hits: res.hits.length,
              mode: "hybrid",
              channelsUsed: res.channelsUsed,
              degraded: res.degraded,
              ...(res.offlineReason ? { offlineReason: res.offlineReason } : {}),
            },
          });
          res.hits.forEach(j);
        } else {
          const hits = await runLexicalSearch(arg);
          j({ meta: { task: arg, hits: hits.length, preview: "none" } });
          hits.forEach(j);
        }
        return 0;
      }
      case "vectors": {
        ensureIndexed();
        const maxItems = flags.limit ? Number(flags.limit) : undefined;
        const vecStats = await indexDocumentVectors(db, {
          ...(maxItems && Number.isFinite(maxItems) && maxItems > 0 ? { maxItems } : {}),
        });
        j({ repo: root, db: dbPath, ...vecStats });
        return 0;
      }
      case "kg": {
        const kgSub = rest[0] ?? "stats";
        if (kgSub === "build") {
          ensureIndexed();
          const st = buildKnowledgeGraph(db, root, { rebuild: flags.full === "1" });
          j({ repo: root, db: dbPath, ...st });
          return 0;
        }
        if (kgSub === "communities") {
          emitRows(listKgCommunities(db, Number(flags.limit ?? 20)));
          return 0;
        }
        if (kgSub === "stats") {
          j({ repo: root, db: dbPath, ...getKgStats(db) });
          return 0;
        }
        const kgQuery = kgSub === "query" ? rest.slice(1).join(" ") : arg;
        j(queryKnowledgeGraph(db, kgQuery, { hops: Number(flags.hops ?? flags.depth ?? 2), limit }));
        return 0;
      }
      case "episodic": {
        const epSub = rest[0] ?? "stats";
        if (epSub === "stats") {
          j({ repo: root, db: dbPath, ...getEpisodicStats(db) });
          return 0;
        }
        if (epSub === "search") {
          emitRows(searchEpisodicTurns(db, rest.slice(1).join(" "), limit));
          return 0;
        }
        if (epSub === "append") {
          const rawJson = rest.slice(1).join(" ").trim();
          let input: {
            ts?: number;
            host?: string;
            sessionId?: string;
            project?: string;
            role?: string;
            promptText: string;
            outputText?: string;
            distilled?: boolean | number;
          };
          if (rawJson.startsWith("{")) {
            const parsed = JSON.parse(rawJson) as Record<string, unknown>;
            input = {
              ts: typeof parsed.ts === "number" ? parsed.ts : undefined,
              host: typeof parsed.host === "string" ? parsed.host : undefined,
              sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : (typeof parsed.session_id === "string" ? parsed.session_id : undefined),
              project: typeof parsed.project === "string" ? parsed.project : undefined,
              role: typeof parsed.role === "string" ? parsed.role : undefined,
              promptText: String(parsed.promptText ?? parsed.prompt_text ?? ""),
              outputText: String(parsed.outputText ?? parsed.output_text ?? ""),
              distilled: Boolean(parsed.distilled),
            };
          } else {
            input = {
              ts: flags.ts ? Number(flags.ts) : undefined,
              host: flags.host,
              sessionId: flags.session,
              project: flags.project ?? basename(root),
              role: flags.role ?? "user",
              promptText: flags.prompt ?? rawJson,
              outputText: flags.output ?? "",
              distilled: flags.distilled === "1",
            };
          }
          j(appendEpisodicTurn(db, input));
          return 0;
        }
        out(HELP);
        return 1;
      }
      case "status":
      case "stats":
        j({ repo: root, db: dbPath, ...(extDb ? { extDb: extDbPath } : {}), ...multiStats(db, extDb) });
        return 0;
      default:
        out(HELP);
        return 1;
    }
  } finally {
    db.close();
    try { extDb?.close(); } catch {}
  }
}

if (import.meta.main) {
  runCli(Bun.argv.slice(2)).then(code => {
    if (code !== 0) process.exit(code);
  }).catch(err => {
    console.error(err);
    process.exit(1);
  });
}
