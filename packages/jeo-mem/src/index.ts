export { openDb } from "./db.ts";
export { appendEvent, readEvents } from "./events.ts";
export type { MemEvent } from "./events.ts";
export { SCHEMA_VERSION } from "./schema.ts";
export { IGNORE_DIRS, isIgnoredDir } from "./ignore.ts";
export { indexDir } from "./indexer.ts";
export { chunkMarkdown } from "./chunk-md.ts";
export { extractScript } from "./extract.ts";
export { hasIndexedFiles, impact, search, stats, whatCalls, whereDefined, whoCalls } from "./query.ts";
export { runCli } from "./cli.ts";
export { runMcpServer, MCP_TOOLS } from "./mcp.ts";
export { isExtScript, extractExtScript } from "./extract-ext.ts";
export { indexExtDir, resolveExtDbPath } from "./indexer-ext.ts";
export type { IndexStats } from "./indexer.ts";
export type { Extracted, RawImport, RawNode, RawRef } from "./extract.ts";
export type { Hit, Loc, QOpts } from "./query.ts";
export { multiImpact, multiSearch, multiStats, multiWhatCalls, multiWhereDefined, multiWhoCalls } from "./query-multi.ts";
export type { DbStats, MultiStats } from "./query-multi.ts";
export {
  DEFAULT_EMBED_URL,
  DEFAULT_RERANK_URL,
  RRF_K,
  buildHybridFtsQuery,
  cosineSimilarity,
  decodeVector,
  embedTexts,
  encodeVector,
  hybridSearch,
  indexDocumentVectors,
  rerankTexts,
  resetCircuitBreakers,
  tokenizeHybridQuery,
} from "./hybrid.ts";
export type {
  EmbedClientOptions,
  HybridHit,
  HybridSearchOptions,
  HybridSearchResult,
  IndexVectorsOptions,
  RerankClientOptions,
  VectorIndexStats,
} from "./hybrid.ts";
export { buildKnowledgeGraph, getKgStats, listKgCommunities, queryKnowledgeGraph } from "./kg.ts";
export type { BuildKgOptions, KgBuildStats, KgCommunity, KgEntity, KgQueryResult, KgRelation, KgStats } from "./kg.ts";
export {
  appendEpisodicTurn,
  getEpisodicStats,
  getUndistilledTurns,
  markTurnsDistilled,
  searchEpisodicTurns,
} from "./episodic.ts";
export type { EpisodicStats, EpisodicTurn, EpisodicTurnInput } from "./episodic.ts";
