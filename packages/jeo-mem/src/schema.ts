export const SCHEMA_VERSION = 2;

export const DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS schema_versions (version INTEGER NOT NULL, applied_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS code_files (
     id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, lang TEXT NOT NULL,
     digest TEXT NOT NULL, mtime INTEGER NOT NULL, indexed_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS code_nodes (
     id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES code_files(id) ON DELETE CASCADE,
     name TEXT NOT NULL, kind TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL,
     exported INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS idx_code_nodes_name ON code_nodes(name)`,
  `CREATE INDEX IF NOT EXISTS idx_code_nodes_file ON code_nodes(file_id)`,
  `CREATE TABLE IF NOT EXISTS code_edges (
     id INTEGER PRIMARY KEY, src_id INTEGER NOT NULL REFERENCES code_nodes(id) ON DELETE CASCADE,
     dst_id INTEGER NOT NULL REFERENCES code_nodes(id) ON DELETE CASCADE, kind TEXT NOT NULL,
     conf TEXT NOT NULL DEFAULT 'name')`,
  `CREATE INDEX IF NOT EXISTS idx_code_edges_dst ON code_edges(dst_id, kind)`,
  `CREATE INDEX IF NOT EXISTS idx_code_edges_src ON code_edges(src_id, kind)`,
  `CREATE TABLE IF NOT EXISTS code_refs (
     id INTEGER PRIMARY KEY, src_id INTEGER NOT NULL REFERENCES code_nodes(id) ON DELETE CASCADE,
     name TEXT NOT NULL, kind TEXT NOT NULL, recv TEXT NOT NULL DEFAULT '')`,
  `CREATE INDEX IF NOT EXISTS idx_code_refs_name ON code_refs(name)`,
  `CREATE TABLE IF NOT EXISTS code_imports (
     id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES code_files(id) ON DELETE CASCADE,
     spec TEXT NOT NULL, imported TEXT NOT NULL, local TEXT NOT NULL, reexport INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS idx_code_imports_file ON code_imports(file_id)`,
  `CREATE TABLE IF NOT EXISTS code_chunks (
     id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES code_files(id) ON DELETE CASCADE,
     heading TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, text TEXT NOT NULL)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS code_nodes_fts USING fts5(name, words)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS code_chunks_fts USING fts5(heading, text)`,
  `CREATE TABLE IF NOT EXISTS doc_vectors (
     doc_key TEXT PRIMARY KEY,
     source_type TEXT NOT NULL,
     path TEXT NOT NULL,
     title TEXT NOT NULL,
     snippet TEXT NOT NULL,
     model TEXT NOT NULL,
     dim INTEGER NOT NULL,
     vec BLOB NOT NULL,
     content_hash TEXT NOT NULL,
     updated_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_doc_vectors_source ON doc_vectors(source_type, path)`,
  `CREATE INDEX IF NOT EXISTS idx_doc_vectors_model ON doc_vectors(model, dim)`,
  `CREATE TABLE IF NOT EXISTS kg_entities (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     kind TEXT NOT NULL,
     summary TEXT NOT NULL,
     source_path TEXT NOT NULL,
     ontology_type TEXT,
     community_id INTEGER,
     confidence REAL DEFAULT 1.0,
     updated_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_kg_entities_name ON kg_entities(name)`,
  `CREATE INDEX IF NOT EXISTS idx_kg_entities_source ON kg_entities(source_path)`,
  `CREATE INDEX IF NOT EXISTS idx_kg_entities_community ON kg_entities(community_id)`,
  `CREATE TABLE IF NOT EXISTS kg_relations (
     src_id TEXT NOT NULL,
     dst_id TEXT NOT NULL,
     rel_type TEXT NOT NULL,
     weight REAL DEFAULT 1.0,
     source_path TEXT NOT NULL,
     PRIMARY KEY(src_id, dst_id, rel_type))`,
  `CREATE INDEX IF NOT EXISTS idx_kg_relations_dst ON kg_relations(dst_id)`,
  `CREATE INDEX IF NOT EXISTS idx_kg_relations_source ON kg_relations(source_path)`,
  `CREATE TABLE IF NOT EXISTS kg_communities (
     id INTEGER PRIMARY KEY,
     label TEXT NOT NULL,
     summary TEXT NOT NULL,
     node_count INTEGER NOT NULL,
     updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS episodic_turns (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     ts INTEGER NOT NULL,
     host TEXT NOT NULL,
     session_id TEXT NOT NULL,
     project TEXT NOT NULL,
     role TEXT NOT NULL,
     content_hash TEXT NOT NULL UNIQUE,
     prompt_text TEXT NOT NULL,
     output_text TEXT NOT NULL,
     distilled INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS idx_episodic_turns_ts ON episodic_turns(ts DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_episodic_turns_distilled ON episodic_turns(distilled, ts)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS episodic_fts USING fts5(
     prompt_text,
     output_text,
     project,
     content='episodic_turns',
     content_rowid='id',
     tokenize='unicode61')`,
  `CREATE TRIGGER IF NOT EXISTS episodic_turns_ai AFTER INSERT ON episodic_turns BEGIN
     INSERT INTO episodic_fts(rowid, prompt_text, output_text, project)
     VALUES (new.id, new.prompt_text, new.output_text, new.project);
   END`,
  `CREATE TRIGGER IF NOT EXISTS episodic_turns_ad AFTER DELETE ON episodic_turns BEGIN
     INSERT INTO episodic_fts(episodic_fts, rowid, prompt_text, output_text, project)
     VALUES ('delete', old.id, old.prompt_text, old.output_text, old.project);
   END`,
  `CREATE TRIGGER IF NOT EXISTS episodic_turns_au AFTER UPDATE OF prompt_text, output_text, project ON episodic_turns BEGIN
     INSERT INTO episodic_fts(episodic_fts, rowid, prompt_text, output_text, project)
     VALUES ('delete', old.id, old.prompt_text, old.output_text, old.project);
     INSERT INTO episodic_fts(rowid, prompt_text, output_text, project)
     VALUES (new.id, new.prompt_text, new.output_text, new.project);
   END`,
];
