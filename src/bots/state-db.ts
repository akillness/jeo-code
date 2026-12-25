/**
 * Lazy global SQLite WAL state database (`<botsHome>/state.db`) for `/bots`.
 *
 * Uses `bun:sqlite` with forward-only `PRAGMA user_version` migrations.
 * Covers all 5 stages cleanly in a single database outside any repo's `.jeo/db/jeo.db`.
 */

import * as fsSync from "node:fs";
import * as path from "node:path";
import { Database } from "bun:sqlite";

export const BOTS_DB_SCHEMA_VERSION = 2;

export interface BotActiveTurnRow {
  id: string;
  slug: string;
  room_id: string | null;
  pid: number;
  started_at: string;
  stop_requested: number;
}

export interface BotLeaseRow {
  lease_key: string;
  owner_pid: number;
  expires_at: number;
}

export interface BotChatRow {
  id: string;
  slug: string;
  title: string;
  session_id: string | null;
  is_home: number;
  cwd: string;
  created_at: string;
  updated_at: string;
}

export interface ChannelBindingRow {
  fleet_bot_id: string;
  channel_id: string;
  slug: string;
  session_id: string | null;
  model: string | null;
  updated_at: string;
}

export interface BotAskRow {
  id: string;
  slug: string;
  fleet_bot_id: string | null;
  channel_id: string | null;
  sender_id: string | null;
  prompt: string;
  reply: string | null;
  status: string;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface BotRoomRow {
  id: string;
  name: string;
  stopped_through_seq: number;
  max_hops: number;
  max_turns: number;
  created_at: string;
}

export interface BotRoomMemberRow {
  room_id: string;
  slug: string;
  stopped_through_seq: number;
  joined_at: string;
}

export interface BotRoomMessageRow {
  sequence: number;
  room_id: string;
  sender: string;
  text: string;
  root_human_seq: number | null;
  hop: number;
  created_at: string;
}

export interface BotRoomHandoffRow {
  id: string;
  room_id: string;
  source_seq: number;
  to_bot: string;
  root_human_seq: number;
  hop: number;
  status: string;
  reply_seq: number | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface BotAutomationRow {
  id: string;
  slug: string;
  name: string;
  schedule_kind: string;
  cron_expr: string | null;
  every_ms: number | null;
  once_at: string | null;
  prompt: string;
  delivery_mode: string;
  delivery_channel_id: string | null;
  enabled: number;
  pause_reason: string | null;
  consecutive_failures: number;
  max_failures: number;
  last_run_at: string | null;
  last_output_hash: string | null;
  created_at: string;
  updated_at: string;
}

export interface BotAutomationRunRow {
  id: string;
  automation_id: string;
  slug: string;
  status: string;
  output: string | null;
  output_hash: string | null;
  delivered: number;
  delivery_status: string | null;
  error: string | null;
  started_at: string;
  finished_at: string | null;
}

export function botsDbPath(botsHome: string): string {
  return path.join(botsHome, "state.db");
}

function migrate(db: Database): void {
  const row = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
  const current = row?.user_version ?? 0;
  if (current > BOTS_DB_SCHEMA_VERSION) {
    throw new Error(`Bots state.db schema version ${current} is newer than supported version ${BOTS_DB_SCHEMA_VERSION}.`);
  }
  if (current < 1) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS bot_chats (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        session_id TEXT,
        is_home INTEGER NOT NULL DEFAULT 0,
        cwd TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_chats_slug ON bot_chats(slug, updated_at DESC);

      CREATE TABLE IF NOT EXISTS channel_bindings (
        fleet_bot_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        session_id TEXT,
        model TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (fleet_bot_id, channel_id)
      );

      CREATE TABLE IF NOT EXISTS bot_asks (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL,
        fleet_bot_id TEXT,
        channel_id TEXT,
        sender_id TEXT,
        prompt TEXT NOT NULL,
        reply TEXT,
        status TEXT NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_asks_slug ON bot_asks(slug, created_at DESC);

      CREATE TABLE IF NOT EXISTS bot_rooms (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        stopped_through_seq INTEGER NOT NULL DEFAULT 0,
        max_hops INTEGER NOT NULL DEFAULT 4,
        max_turns INTEGER NOT NULL DEFAULT 12,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bot_room_members (
        room_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        stopped_through_seq INTEGER NOT NULL DEFAULT 0,
        joined_at TEXT NOT NULL,
        PRIMARY KEY (room_id, slug),
        FOREIGN KEY (room_id) REFERENCES bot_rooms(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS bot_room_messages (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        text TEXT NOT NULL,
        root_human_seq INTEGER,
        hop INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        FOREIGN KEY (room_id) REFERENCES bot_rooms(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_bot_room_messages_room ON bot_room_messages(room_id, sequence ASC);

      CREATE TABLE IF NOT EXISTS bot_room_handoffs (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        source_seq INTEGER NOT NULL,
        to_bot TEXT NOT NULL,
        root_human_seq INTEGER NOT NULL,
        hop INTEGER NOT NULL,
        status TEXT NOT NULL,
        reply_seq INTEGER,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (room_id, source_seq, to_bot),
        FOREIGN KEY (room_id) REFERENCES bot_rooms(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_bot_room_handoffs_room ON bot_room_handoffs(room_id, status, source_seq);

      CREATE TABLE IF NOT EXISTS bot_automations (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        schedule_kind TEXT NOT NULL,
        cron_expr TEXT,
        every_ms INTEGER,
        once_at TEXT,
        prompt TEXT NOT NULL,
        delivery_mode TEXT NOT NULL DEFAULT 'on_change',
        delivery_channel_id TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        pause_reason TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        max_failures INTEGER NOT NULL DEFAULT 5,
        last_run_at TEXT,
        last_output_hash TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_automations_slug ON bot_automations(slug, enabled);

      CREATE TABLE IF NOT EXISTS bot_automation_runs (
        id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        status TEXT NOT NULL,
        output TEXT,
        output_hash TEXT,
        delivered INTEGER NOT NULL DEFAULT 0,
        delivery_status TEXT,
        error TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        FOREIGN KEY (automation_id) REFERENCES bot_automations(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_bot_automation_runs_auto ON bot_automation_runs(automation_id, started_at DESC);

      PRAGMA user_version = 1;
    `);
  }
  if (current < 2) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS bot_active_turns (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL,
        room_id TEXT,
        pid INTEGER NOT NULL,
        started_at TEXT NOT NULL,
        stop_requested INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_bot_active_turns_slug ON bot_active_turns(slug);

      CREATE TABLE IF NOT EXISTS bot_leases (
        lease_key TEXT PRIMARY KEY,
        owner_pid INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      PRAGMA user_version = ${BOTS_DB_SCHEMA_VERSION};
    `);
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function openBotsDb(botsHome: string): Database {
  fsSync.mkdirSync(botsHome, { recursive: true, mode: 0o700 });
  const dbPath = botsDbPath(botsHome);
  const db = new Database(dbPath);
  try {
    fsSync.chmodSync(dbPath, 0o600);
  } catch {
    /* ignore */
  }
  // busy_timeout MUST be set before WAL mode so concurrent first-opens wait instead of throwing SQLITE_BUSY.
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  migrate(db);
  return db;
}

export function withBotsDb<T>(botsHome: string, fn: (db: Database) => T): T {
  const db = openBotsDb(botsHome);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export function upsertBotChat(
  db: Database,
  input: {
    id: string;
    slug: string;
    title: string;
    sessionId?: string | null;
    isHome?: boolean;
    cwd: string;
  },
): BotChatRow {
  const now = new Date().toISOString();
  db.query(
    `INSERT INTO bot_chats (id, slug, title, session_id, is_home, cwd, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       title = excluded.title,
       session_id = COALESCE(excluded.session_id, bot_chats.session_id),
       cwd = excluded.cwd,
       updated_at = excluded.updated_at`,
  ).run(input.id, input.slug, input.title, input.sessionId ?? null, input.isHome ? 1 : 0, input.cwd, now, now);
  return db.query<BotChatRow, [string]>("SELECT * FROM bot_chats WHERE id = ?").get(input.id)!;
}

export function getBotChat(db: Database, id: string): BotChatRow | null {
  return db.query<BotChatRow, [string]>("SELECT * FROM bot_chats WHERE id = ?").get(id) ?? null;
}

export function getOrCreateHomeChat(db: Database, slug: string, cwd: string): BotChatRow {
  const existing = db
    .query<BotChatRow, [string]>("SELECT * FROM bot_chats WHERE slug = ? AND is_home = 1 ORDER BY updated_at DESC LIMIT 1")
    .get(slug);
  if (existing) return existing;
  return upsertBotChat(db, {
    id: `home-${slug}`,
    slug,
    title: "Home Chat",
    isHome: true,
    cwd,
  });
}

export function listBotChats(db: Database, slug: string): BotChatRow[] {
  return db
    .query<BotChatRow, [string]>("SELECT * FROM bot_chats WHERE slug = ? ORDER BY is_home DESC, updated_at DESC")
    .all(slug);
}

export function deleteBotStateRows(db: Database, slug: string): void {
  db.query("DELETE FROM bot_chats WHERE slug = ?").run(slug);
  db.query("DELETE FROM channel_bindings WHERE slug = ?").run(slug);
  db.query("DELETE FROM bot_asks WHERE slug = ?").run(slug);
  db.query("DELETE FROM bot_room_members WHERE slug = ?").run(slug);
  db.query("DELETE FROM bot_automations WHERE slug = ?").run(slug);
  db.query("DELETE FROM bot_active_turns WHERE slug = ?").run(slug);
}

export function registerDbActiveTurn(db: Database, input: { id: string; slug: string; roomId?: string | null; pid?: number }): void {
  const now = new Date().toISOString();
  db.query(
    `INSERT OR REPLACE INTO bot_active_turns (id, slug, room_id, pid, started_at, stop_requested)
     VALUES (?, ?, ?, ?, ?, 0)`,
  ).run(input.id, input.slug, input.roomId ?? null, input.pid ?? process.pid, now);
}

export function unregisterDbActiveTurn(db: Database, id: string): void {
  db.query("DELETE FROM bot_active_turns WHERE id = ?").run(id);
}

export function requestDbTurnStop(db: Database, opts: { slug?: string; roomId?: string } = {}): number {
  // Prune crashed/dead PID rows first so stop counts stay accurate (R10).
  const all = db.query<BotActiveTurnRow, []>("SELECT * FROM bot_active_turns").all();
  for (const row of all) {
    if (!isPidAlive(row.pid)) {
      db.query("DELETE FROM bot_active_turns WHERE id = ?").run(row.id);
    }
  }
  if (opts.roomId) {
    return db.query("UPDATE bot_active_turns SET stop_requested = 1 WHERE room_id = ?").run(opts.roomId).changes;
  }
  if (opts.slug) {
    return db.query("UPDATE bot_active_turns SET stop_requested = 1 WHERE slug = ?").run(opts.slug).changes;
  }
  return db.query("UPDATE bot_active_turns SET stop_requested = 1").run().changes;
}

export function isDbTurnStopRequested(db: Database, id: string): boolean {
  const row = db.query<{ stop_requested: number }, [string]>("SELECT stop_requested FROM bot_active_turns WHERE id = ?").get(id);
  // Treat a deleted/missing row (e.g., `jeo bots remove` while running) as stop requested (N4).
  return !row || row.stop_requested === 1;
}

export function listDbActiveTurns(db: Database): BotActiveTurnRow[] {
  return db.query<BotActiveTurnRow, []>("SELECT * FROM bot_active_turns ORDER BY started_at ASC").all();
}

export function tryAcquireLease(db: Database, leaseKey: string, ttlMs: number, ownerPid = process.pid, now = Date.now()): boolean {
  const expiresAt = now + Math.max(1_000, ttlMs);
  db.exec("SAVEPOINT sp_lease");
  try {
    const existing = db.query<BotLeaseRow, [string]>("SELECT * FROM bot_leases WHERE lease_key = ?").get(leaseKey);
    if (existing && existing.expires_at > now && isPidAlive(existing.owner_pid)) {
      db.exec("RELEASE sp_lease");
      return false;
    }
    db.query(
      `INSERT INTO bot_leases (lease_key, owner_pid, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(lease_key) DO UPDATE SET owner_pid = excluded.owner_pid, expires_at = excluded.expires_at`,
    ).run(leaseKey, ownerPid, expiresAt);
    db.exec("RELEASE sp_lease");
    return true;
  } catch (err) {
    db.exec("ROLLBACK TO sp_lease; RELEASE sp_lease");
    throw err;
  }
}

export function releaseLease(db: Database, leaseKey: string, ownerPid = process.pid): void {
  db.query("DELETE FROM bot_leases WHERE lease_key = ? AND owner_pid = ?").run(leaseKey, ownerPid);
}

export function hasActiveLease(db: Database, leaseKey: string, now = Date.now()): boolean {
  const existing = db.query<BotLeaseRow, [string]>("SELECT * FROM bot_leases WHERE lease_key = ?").get(leaseKey);
  return Boolean(existing && existing.expires_at > now && isPidAlive(existing.owner_pid));
}
