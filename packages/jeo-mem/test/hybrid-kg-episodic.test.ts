import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  IGNORE_DIRS,
  appendEpisodicTurn,
  buildHybridFtsQuery,
  buildKnowledgeGraph,
  cosineSimilarity,
  decodeVector,
  encodeVector,
  getEpisodicStats,
  getKgStats,
  getUndistilledTurns,
  hybridSearch,
  indexDir,
  indexDocumentVectors,
  indexExtDir,
  isIgnoredDir,
  listKgCommunities,
  markTurnsDistilled,
  openDb,
  queryKnowledgeGraph,
  resetCircuitBreakers,
  runCli,
  search,
  searchEpisodicTurns,
  tokenizeHybridQuery,
  whereDefined,
} from "../src/index.ts";

afterEach(() => {
  resetCircuitBreakers();
});

test("db.ts sets PRAGMA busy_timeout before journal_mode=WAL and supports readOnly open without DDL mutation", () => {
  const dbSrc = readFileSync(join(import.meta.dir, "..", "src", "db.ts"), "utf8");
  const busyIdx = dbSrc.indexOf("PRAGMA busy_timeout=5000;");
  const walIdx = dbSrc.indexOf("PRAGMA journal_mode=WAL;");
  expect(busyIdx).toBeGreaterThan(-1);
  expect(walIdx).toBeGreaterThan(-1);
  expect(busyIdx).toBeLessThan(walIdx);

  const dir = mkdtempSync(join(tmpdir(), "jm-ro-open-"));
  const dbPath = join(dir, "jeo.db");
  try {
    const rw = openDb(dbPath, { readOnly: false });
    const timeout = rw.query<{ timeout: number }, []>("PRAGMA busy_timeout").get();
    const jm = rw.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get();
    expect(timeout?.timeout).toBe(5000);
    expect(jm?.journal_mode.toLowerCase()).toBe("wal");
    writeFileSync(join(dir, "a.ts"), "export function alphaRo() { return 1; }\n");
    indexDir(rw, dir);
    rw.close();

    const mtimeBefore = statSync(dbPath).mtimeMs;
    const ro = openDb(dbPath, { readOnly: true });
    expect(whereDefined(ro, "alphaRo")[0]?.path).toBe("a.ts");
    expect(() => ro.exec("CREATE TABLE should_fail (id INT)")).toThrow();
    ro.close();
    expect(statSync(dbPath).mtimeMs).toBe(mtimeBefore);

    if (process.getuid?.() !== 0) {
      chmodSync(dbPath, 0o444);
      chmodSync(dir, 0o555);
      const roLocked = openDb(dbPath, { readOnly: true });
      expect(whereDefined(roLocked, "alphaRo")[0]?.path).toBe("a.ts");
      roLocked.close();
    }
  } finally {
    chmodSync(dir, 0o700);
    if (existsSync(dbPath)) chmodSync(dbPath, 0o600);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shared IGNORE_DIRS handles case-insensitive dirs and dot-dirs without Object.prototype collisions", () => {
  expect(IGNORE_DIRS.has("library")).toBe(true);
  expect(IGNORE_DIRS.has("builds")).toBe(true);
  expect(isIgnoredDir("Builds")).toBe(true);
  expect(isIgnoredDir("Library")).toBe(true);
  expect(isIgnoredDir("Temp")).toBe(true);
  expect(isIgnoredDir("Logs")).toBe(true);
  expect(isIgnoredDir(".venv")).toBe(true);
  expect(isIgnoredDir(".zvec-grep")).toBe(true);
  expect(isIgnoredDir(".hidden-cache")).toBe(true);
  expect(isIgnoredDir("constructor")).toBe(false);
  expect(isIgnoredDir("toString")).toBe(false);
  expect(isIgnoredDir("valueOf")).toBe(false);
  expect(isIgnoredDir("src")).toBe(false);

  const root = mkdtempSync(join(tmpdir(), "jm-ignore-"));
  try {
    mkdirSync(join(root, "Builds"), { recursive: true });
    mkdirSync(join(root, "Library"), { recursive: true });
    mkdirSync(join(root, "constructor"), { recursive: true });
    mkdirSync(join(root, "toString"), { recursive: true });
    writeFileSync(join(root, "Builds", "skip.ts"), "export function skipBuildFn() {}\n");
    writeFileSync(join(root, "Library", "skip.go"), "package lib\nfunc SkipLibFn() {}\n");
    writeFileSync(join(root, "constructor", "keep.ts"), "export function keepCtorFn() {}\n");
    writeFileSync(join(root, "toString", "keep.go"), "package str\nfunc KeepToStringFn() {}\n");

    const db = openDb(":memory:");
    const extDb = openDb(":memory:");
    indexDir(db, root);
    indexExtDir(extDb, root);
    expect(whereDefined(db, "skipBuildFn")).toEqual([]);
    expect(whereDefined(db, "keepCtorFn")[0]?.path).toBe("constructor/keep.ts");
    expect(whereDefined(extDb, "SkipLibFn")).toEqual([]);
    expect(whereDefined(extDb, "KeepToStringFn")[0]?.path).toBe("toString/keep.go");
    db.close();
    extDb.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("oversized (>1MB) and binary files are evicted from code_files/FTS on reindex", () => {
  const root = mkdtempSync(join(tmpdir(), "jm-evict-"));
  try {
    const tsFile = join(root, "grow.ts");
    const tsBin = join(root, "turnbin.ts");
    const goFile = join(root, "grow.go");
    writeFileSync(tsFile, "export function staleOversizedTs() { return 1; }\n");
    writeFileSync(tsBin, "export function staleBinaryTs() { return 2; }\n");
    writeFileSync(goFile, "package p\nfunc StaleOversizedGo() {}\n");

    const db = openDb(":memory:");
    const extDb = openDb(":memory:");
    indexDir(db, root);
    indexExtDir(extDb, root);
    expect(whereDefined(db, "staleOversizedTs").length).toBe(1);
    expect(whereDefined(db, "staleBinaryTs").length).toBe(1);
    expect(whereDefined(extDb, "StaleOversizedGo").length).toBe(1);

    const future = new Date(Date.now() + 10_000);
    writeFileSync(tsFile, `export const big = "${"x".repeat(1_050_000)}";\n`);
    writeFileSync(tsBin, "export const b = '\u0000\u0001';\n");
    writeFileSync(goFile, `package p\n// ${"g".repeat(1_050_000)}\nfunc StaleOversizedGo() {}\n`);
    utimesSync(tsFile, future, future);
    utimesSync(tsBin, future, future);
    utimesSync(goFile, future, future);

    const s1 = indexDir(db, root);
    const s2 = indexExtDir(extDb, root);
    expect(s1.removed).toBe(2);
    expect(s2.removed).toBe(1);
    expect(whereDefined(db, "staleOversizedTs")).toEqual([]);
    expect(whereDefined(db, "staleBinaryTs")).toEqual([]);
    expect(search(db, "staleOversizedTs")).toEqual([]);
    expect(whereDefined(extDb, "StaleOversizedGo")).toEqual([]);
    db.close();
    extDb.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("vector encode/decode/cosine helpers and 2-char/Korean tokenization", () => {
  const vec = [0.25, -0.5, 1.0, 0.0];
  const decoded = decodeVector(encodeVector(vec));
  expect(decoded.length).toBe(4);
  expect(cosineSimilarity(vec, decoded)).toBeCloseTo(1.0, 5);
  expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);
  expect(cosineSimilarity([1, 2], [1, 2, 3])).toBe(0);

  const toks = tokenizeHybridQuery("db fs ai 봇 디스코드 the a");
  expect(toks).toContain("db");
  expect(toks).toContain("fs");
  expect(toks).toContain("ai");
  expect(toks).toContain("봇");
  expect(toks).toContain("디스코드");
  expect(toks).not.toContain("the");
  expect(toks).not.toContain("a");
  expect(buildHybridFtsQuery("봇 db")).toContain('"봇"*');
  expect(buildHybridFtsQuery("봇 db")).toContain('"db"*');
});

test("3-channel RRF hybrid search with mocked bge-m3 & bge-reranker-v2-m3 supports Korean->English retrieval and offline circuit breaker", async () => {
  const root = mkdtempSync(join(tmpdir(), "jm-hybrid-"));
  const embedCalls: number[] = [];
  const rerankCalls: number[] = [];

  const mockEmbed = (text: string): number[] => {
    const low = text.toLowerCase();
    const isDiscord = low.includes("discord") || low.includes("디스코드") || low.includes("봇");
    const isDb = low.includes("sqlite") || low.includes("ledger") || low.includes("db");
    if (isDiscord) return [0.95, 0.05, 0.0];
    if (isDb) return [0.05, 0.95, 0.0];
    return [0.0, 0.0, 1.0];
  };

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/embeddings") {
        const body = (await req.json()) as { input: string[] };
        embedCalls.push(body.input.length);
        return Response.json({
          model: "bge-m3",
          object: "list",
          data: body.input.map((t, index) => ({ index, embedding: mockEmbed(t) })),
        });
      }
      if (url.pathname === "/v1/rerank") {
        const body = (await req.json()) as { query: string; documents: string[] };
        rerankCalls.push(body.documents.length);
        const results = body.documents.map((doc, index) => ({
          index,
          relevance_score: doc.toLowerCase().includes("discord") ? 0.99 : doc.toLowerCase().includes("ledger") ? 0.2 : 0.1,
        }));
        return Response.json({ model: "bge-reranker-v2-m3", object: "list", results });
      }
      return new Response("Not found", { status: 404 });
    },
  });

  try {
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "docs", "discord.md"), "# Discord Integration\nWebhook gateway and slash command bridge.\n");
    writeFileSync(join(root, "docs", "ledger.md"), "# Ledger Storage\nSQLite append-only WAL database engine.\n");
    writeFileSync(join(root, "docs", "misc.md"), "# Theme Guide\nColor tokens and spacing scale.\n");

    const db = openDb(":memory:");
    indexDir(db, root);
    buildKnowledgeGraph(db, root);

    const embedUrl = `http://127.0.0.1:${server.port}/v1/embeddings`;
    const rerankUrl = `http://127.0.0.1:${server.port}/v1/rerank`;

    // First pass embeds docs + kg entities
    const v1 = await indexDocumentVectors(db, { embedUrl, includeNodes: false, includeKg: true });
    expect(v1.embedded).toBeGreaterThanOrEqual(6);
    expect(v1.failed).toBe(0);
    expect(v1.model).toBe("bge-m3");

    // Second pass skips unchanged rows
    const v2 = await indexDocumentVectors(db, { embedUrl, includeNodes: false, includeKg: true });
    expect(v2.embedded).toBe(0);
    expect(v2.skipped).toBe(v1.embedded);

    // Korean query matches English discord doc via dense vector + reranker
    const res = await hybridSearch(db, "디스코드 봇", { embedUrl, rerankUrl, limit: 5 });
    expect(res.degraded).toBe(false);
    expect(res.channelsUsed.vector).toBe(true);
    expect(res.channelsUsed.rerank).toBe(true);
    expect(res.channelsUsed.kg).toBe(true);
    expect(res.hits[0]?.path).toBe("docs/discord.md");
    expect(res.hits[0]?.rerankScore).toBeCloseTo(0.99, 2);

    // Remove discord.md -> orphan vectors removed
    rmSync(join(root, "docs", "discord.md"));
    indexDir(db, root);
    buildKnowledgeGraph(db, root);
    const v3 = await indexDocumentVectors(db, { embedUrl, includeNodes: false, includeKg: true });
    expect(v3.removed).toBeGreaterThanOrEqual(1);

    // Offline circuit breaker: unreachable port fails once then short-circuits
    const deadEmbed = "http://127.0.0.1:1/v1/embeddings";
    const deadRerank = "http://127.0.0.1:1/v1/rerank";
    const off1 = await hybridSearch(db, "sqlite ledger", {
      embedUrl: deadEmbed,
      rerankUrl: deadRerank,
      timeoutMs: 250,
      backoffMs: 30_000,
    });
    expect(off1.degraded).toBe(true);
    expect(off1.channelsUsed.lexical).toBe(true);
    expect(off1.channelsUsed.vector).toBe(false);
    expect(off1.channelsUsed.rerank).toBe(false);
    expect(off1.hits.some((h) => h.path === "docs/ledger.md")).toBe(true);

    const t0 = performance.now();
    const off2 = await hybridSearch(db, "sqlite ledger", {
      embedUrl: deadEmbed,
      rerankUrl: deadRerank,
      timeoutMs: 250,
      backoffMs: 30_000,
    });
    expect(performance.now() - t0).toBeLessThan(100);
    expect(off2.degraded).toBe(true);
    expect(off2.offlineReason).toContain("circuit open");

    db.close();
  } finally {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test("incremental KG indexes OKF frontmatter links, wikilinks, code hubs, compact communities, and removes deleted files", () => {
  const root = mkdtempSync(join(tmpdir(), "jm-kg-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, ".jeo", "memory", "concepts"), { recursive: true });
    writeFileSync(join(root, "src", "auth.ts"), "export function verifyToken() { return loadSession(); }\nexport function loadSession() { return true; }\n");
    writeFileSync(
      join(root, ".jeo", "memory", "concepts", "auth-flow.md"),
      [
        "---",
        "title: Auth Flow",
        "ontology_type: security:policy",
        "tags: [auth, session]",
        "links:",
        "  - token-store",
        "---",
        "Uses [[WikiGateway]] and [Token Store](./token-store.md) with `verifyToken`.",
      ].join("\n"),
    );
    writeFileSync(
      join(root, ".jeo", "memory", "concepts", "token-store.md"),
      "---\ntitle: Token Store\ntags: [auth]\n---\nPersists rotated session keys.\n",
    );
    writeFileSync(join(root, "architecture.md"), "# Architecture\nAuthFlow relies on [[Auth Flow]] and `loadSession`.\n");

    const db = openDb(":memory:");
    indexDir(db, root);
    const st = buildKnowledgeGraph(db, root);
    expect(st.entities).toBeGreaterThanOrEqual(5);
    expect(st.relations).toBeGreaterThanOrEqual(4);
    expect(st.communities).toBeGreaterThanOrEqual(1);

    const q = queryKnowledgeGraph(db, "Auth Flow", { hops: 2, limit: 10 });
    expect(q.seeds.some((e) => e.name === "Auth Flow" && e.ontologyType === "security:policy")).toBe(true);
    expect(q.entities.some((e) => e.name === "Token Store")).toBe(true);
    expect(q.entities.some((e) => e.name === "verifyToken")).toBe(true);
    expect(q.relations.some((r) => r.relType === "links_to")).toBe(true);
    expect(q.relations.some((r) => r.relType === "wikilink")).toBe(true);

    const comms = listKgCommunities(db, 20);
    expect(comms.length).toBe(st.communities);
    expect(comms.every((c) => c.summary.length <= 400)).toBe(true);

    // Delete OKF file -> stale entities removed
    rmSync(join(root, ".jeo", "memory", "concepts", "token-store.md"));
    const st2 = buildKnowledgeGraph(db, root);
    expect(st2.removed).toBeGreaterThanOrEqual(1);
    expect(getKgStats(db).entities).toBe(st2.entities);
    expect(db.query("SELECT 1 FROM kg_entities WHERE id = 'okf:.jeo/memory/concepts/token-store.md'").get()).toBeNull();
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("episodic store supports O(1) append, SHA-256 dedup, FTS5 search, and undistilled tracking", () => {
  const db = openDb(":memory:");
  const r1 = appendEpisodicTurn(db, {
    ts: 1000,
    host: "mac",
    sessionId: "s1",
    project: "jeo-code",
    role: "user",
    promptText: "디스코드 봇 배포 절차 확인해줘",
    outputText: "deploy_bot 스크립트에서 restart_service 호출",
  });
  const r2 = appendEpisodicTurn(db, {
    ts: 2000,
    host: "mac",
    sessionId: "s2",
    project: "jeo-code",
    role: "user",
    promptText: "디스코드 봇 배포 절차 확인해줘",
    outputText: "deploy_bot 스크립트에서 restart_service 호출",
  });
  const r3 = appendEpisodicTurn(db, {
    ts: 3000,
    host: "mac",
    sessionId: "s1",
    project: "jeo-code",
    role: "user",
    promptText: "SQLite WAL busy_timeout setting",
    outputText: "Run PRAGMA busy_timeout=5000 before journal_mode=WAL",
  });

  expect(r1.inserted).toBe(true);
  expect(r1.id).not.toBeNull();
  expect(r2.inserted).toBe(false);
  expect(r2.id).toBe(r1.id);
  expect(r3.inserted).toBe(true);
  expect(r3.id).not.toBeNull();

  const hits = searchEpisodicTurns(db, "디스코드 봇", 5);
  expect(hits.length).toBe(1);
  expect(hits[0]?.id).toBe(r1.id!);
  expect(searchEpisodicTurns(db, "busy_timeout", 5)[0]?.id).toBe(r3.id!);

  expect(getUndistilledTurns(db, 10).map((t) => t.id)).toEqual([r1.id!, r3.id!]);
  expect(markTurnsDistilled(db, [r1.id!])).toBe(1);
  expect(getEpisodicStats(db)).toEqual({
    total: 2,
    undistilled: 1,
    distilled: 1,
    latestTs: 3000,
  });
  db.close();
});

test("CLI supports --refresh, pure-ext DB check, HELP flags, --hybrid/--lexical/--rerank/--no-rerank, kg, and episodic subcommands", async () => {
  const helpOut: string[] = [];
  expect(await runCli(["help"], (s) => helpOut.push(s))).toBe(0);
  const helpText = helpOut.join("\n");
  for (const flag of ["--refresh", "--hybrid", "--lexical", "--rerank", "--no-rerank", "kg", "episodic"]) {
    expect(helpText).toContain(flag);
  }

  // 1. Mixed repo: stale without --refresh, fresh with --refresh
  const repo = mkdtempSync(join(tmpdir(), "jm-cli-refresh-"));
  try {
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "one.ts"), "export function initialFn() { return 1; }\n");
    expect(await runCli(["build", "--repo", repo], () => {})).toBe(0);

    writeFileSync(join(repo, "src", "two.ts"), "export function laterAddedFn() { return 2; }\n");
    const staleOut: string[] = [];
    expect(await runCli(["where-defined", "laterAddedFn", "--repo", repo, "--json"], (s) => staleOut.push(s))).toBe(0);
    expect(JSON.parse(staleOut[0] ?? "[]")).toEqual([]);

    const freshOut: string[] = [];
    expect(await runCli(["where-defined", "laterAddedFn", "--repo", repo, "--refresh", "--json"], (s) => freshOut.push(s))).toBe(0);
    expect(JSON.parse(freshOut[0] ?? "[]")[0]?.path).toBe("src/two.ts");

    // --hybrid --no-rerank and --lexical
    const hybOut: string[] = [];
    expect(await runCli(["query", "initialFn", "--repo", repo, "--hybrid", "--no-rerank"], (s) => hybOut.push(s))).toBe(0);
    const hybJson = JSON.parse(hybOut[0] ?? "{}");
    expect(hybJson.channelsUsed?.lexical).toBe(true);
    expect(hybJson.channelsUsed?.rerank).toBe(false);

    const lexOut: string[] = [];
    expect(await runCli(["query", "initialFn", "--repo", repo, "--lexical", "--json"], (s) => lexOut.push(s))).toBe(0);
    expect(JSON.parse(lexOut[0] ?? "[]").some((h: { path: string }) => h.path === "src/one.ts")).toBe(true);

    // kg build / query / communities / stats
    const kgBuildOut: string[] = [];
    expect(await runCli(["kg", "build", "--repo", repo], (s) => kgBuildOut.push(s))).toBe(0);
    expect(JSON.parse(kgBuildOut[0] ?? "{}").entities).toBeGreaterThanOrEqual(2);

    const kgQueryOut: string[] = [];
    expect(await runCli(["kg", "query", "initialFn", "--repo", repo], (s) => kgQueryOut.push(s))).toBe(0);
    expect(JSON.parse(kgQueryOut[0] ?? "{}").seeds.length).toBeGreaterThanOrEqual(1);

    const kgCommOut: string[] = [];
    expect(await runCli(["kg", "communities", "--repo", repo, "--json"], (s) => kgCommOut.push(s))).toBe(0);
    expect(JSON.parse(kgCommOut[0] ?? "[]").length).toBeGreaterThanOrEqual(1);

    const kgStatsOut: string[] = [];
    expect(await runCli(["kg", "stats", "--repo", repo], (s) => kgStatsOut.push(s))).toBe(0);
    expect(JSON.parse(kgStatsOut[0] ?? "{}").entities).toBeGreaterThanOrEqual(2);

    // episodic append / search / stats
    const epAppendOut: string[] = [];
    expect(
      await runCli(
        ["episodic", "append", "--repo", repo, "--prompt", "check cache layer", "--output", "verified ttl"],
        (s) => epAppendOut.push(s),
      ),
    ).toBe(0);
    expect(JSON.parse(epAppendOut[0] ?? "{}").inserted).toBe(true);

    const epSearchOut: string[] = [];
    expect(await runCli(["episodic", "search", "cache", "--repo", repo, "--json"], (s) => epSearchOut.push(s))).toBe(0);
    expect(JSON.parse(epSearchOut[0] ?? "[]").length).toBe(1);

    const epStatsOut: string[] = [];
    expect(await runCli(["episodic", "stats", "--repo", repo], (s) => epStatsOut.push(s))).toBe(0);
    expect(JSON.parse(epStatsOut[0] ?? "{}").total).toBe(1);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }

  // 2. Pure-ext repo: ensureIndexed checks extDb so stale without --refresh, fresh with --refresh
  const extRepo = mkdtempSync(join(tmpdir(), "jm-cli-pure-ext-"));
  try {
    mkdirSync(join(extRepo, "cmd"), { recursive: true });
    writeFileSync(join(extRepo, "cmd", "a.go"), "package cmd\nfunc FirstGoFn() {}\n");
    expect(await runCli(["build", "--repo", extRepo], () => {})).toBe(0);

    writeFileSync(join(extRepo, "cmd", "b.go"), "package cmd\nfunc SecondGoFn() {}\n");
    const staleGo: string[] = [];
    expect(await runCli(["where-defined", "SecondGoFn", "--repo", extRepo, "--json"], (s) => staleGo.push(s))).toBe(0);
    expect(JSON.parse(staleGo[0] ?? "[]")).toEqual([]);

    const freshGo: string[] = [];
    expect(await runCli(["where-defined", "SecondGoFn", "--repo", extRepo, "--refresh", "--json"], (s) => freshGo.push(s))).toBe(0);
    expect(JSON.parse(freshGo[0] ?? "[]")[0]?.path).toBe("cmd/b.go");
  } finally {
    rmSync(extRepo, { recursive: true, force: true });
  }
});
