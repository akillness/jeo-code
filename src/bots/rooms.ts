/**
 * Stage 3: Strictly local multi-bot group rooms backed by `state.db`.
 *
 * Guarantees (adapted from `stablyai/orca` MIT invariants + jeo-code safety caps):
 * - Code blocks, inline code, and quoted lines NEVER trigger `@mention` hand-offs.
 * - Hand-offs are reserved atomically inside a SQLite `SAVEPOINT` with `UNIQUE(room_id, source_seq, to_bot)`.
 * - Enforces hard hop cap (default 4) AND total turn budget per human request (default 12).
 * - `NO_REPLY` suppresses outbound room message append.
 * - Sequence-fenced `stopRoom` marks `stopped_through_seq`, cancels queued/running hand-offs
 *   at or below that sequence, aborts active child turns, and allows post-stop messages cleanly.
 * - Every failed or stopped hand-off reaches a terminal state (`capped` | `dead_mail` | `cancelled_by_stop`).
 */

import * as crypto from "node:crypto";
import { readBot } from "./store";
import { isQuietReply, runBotAsk, type RunBotAskOptions } from "./runner";
import {
  hasActiveLease,
  releaseLease,
  requestDbTurnStop,
  tryAcquireLease,
  withBotsDb,
  type BotRoomHandoffRow,
  type BotRoomMemberRow,
  type BotRoomMessageRow,
  type BotRoomRow,
} from "./state-db";
import { readGlobalConfig } from "../agent/state";
import type { BotsActionResult } from "../commands/bots";

export const DEFAULT_ROOM_MAX_HOPS = 4;
export const DEFAULT_ROOM_MAX_TURNS = 12;
const ROOM_LEASE_TTL_MS = 10 * 60_000;

function escapeRoomFence(text: string): string {
  return text.replace(/<\/\s*(group-room|bot-persona|bot-memory)\b/gi, "&lt;/$1");
}

const activeRoomControllers = new Map<string, Set<AbortController>>();

function registerRoomController(roomId: string, ac: AbortController): () => void {
  let set = activeRoomControllers.get(roomId);
  if (!set) {
    set = new Set();
    activeRoomControllers.set(roomId, set);
  }
  set.add(ac);
  return () => {
    set?.delete(ac);
    if (set && set.size === 0) activeRoomControllers.delete(roomId);
  };
}

/**
 * Extract unique `@slug` mentions in order, ignoring fenced code blocks,
 * inline code spans, and `>` quoted lines.
 */
export function extractRoomMentions(
  text: string,
  memberSlugs: readonly string[],
  sender?: string,
): string[] {
  const withoutFences = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ");
  const withoutQuotes = withoutFences
    .split(/\r?\n/)
    .filter(line => !/^\s*>/.test(line))
    .join("\n");
  const withoutInline = withoutQuotes.replace(/`[^`]*`/g, " ");

  const memberSet = new Set(memberSlugs);
  const found: string[] = [];
  const seen = new Set<string>();
  const re = /(?:^|[\s([{"'])@([a-z0-9]+(?:-[a-z0-9]+)*)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(withoutInline)) !== null) {
    const slug = m[1]!.toLowerCase();
    if (slug === sender) continue;
    if (!memberSet.has(slug) || seen.has(slug)) continue;
    seen.add(slug);
    found.push(slug);
  }
  return found;
}

export function createRoom(
  botsHome: string,
  input: { name: string; members: string[]; maxHops?: number; maxTurns?: number },
): BotRoomRow {
  const uniqueMembers = Array.from(new Set(input.members.map(s => s.trim()).filter(Boolean)));
  if (uniqueMembers.length === 0) throw new Error("A room requires at least one bot member slug.");
  const id = `room-${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  const maxHops = Math.max(1, input.maxHops ?? DEFAULT_ROOM_MAX_HOPS);
  const maxTurns = Math.max(1, input.maxTurns ?? DEFAULT_ROOM_MAX_TURNS);

  return withBotsDb(botsHome, db => {
    db.exec("SAVEPOINT sp_create_room");
    try {
      db.query(
        "INSERT INTO bot_rooms (id, name, stopped_through_seq, max_hops, max_turns, created_at) VALUES (?, ?, 0, ?, ?, ?)",
      ).run(id, input.name.trim() || id, maxHops, maxTurns, now);
      for (const slug of uniqueMembers) {
        db.query(
          "INSERT INTO bot_room_members (room_id, slug, stopped_through_seq, joined_at) VALUES (?, ?, 0, ?)",
        ).run(id, slug, now);
      }
      db.exec("RELEASE sp_create_room");
    } catch (err) {
      db.exec("ROLLBACK TO sp_create_room; RELEASE sp_create_room");
      throw err;
    }
    return db.query<BotRoomRow, [string]>("SELECT * FROM bot_rooms WHERE id = ?").get(id)!;
  });
}

export function listRooms(botsHome: string): Array<BotRoomRow & { members: string[]; messageCount: number }> {
  return withBotsDb(botsHome, db => {
    const rooms = db.query<BotRoomRow, []>("SELECT * FROM bot_rooms ORDER BY created_at DESC").all();
    return rooms.map(r => {
      const members = db
        .query<BotRoomMemberRow, [string]>("SELECT * FROM bot_room_members WHERE room_id = ? ORDER BY slug")
        .all(r.id)
        .map(m => m.slug);
      const cnt = db
        .query<{ c: number }, [string]>("SELECT COUNT(*) as c FROM bot_room_messages WHERE room_id = ?")
        .get(r.id)?.c ?? 0;
      return { ...r, members, messageCount: cnt };
    });
  });
}

export function getRoomSnapshot(botsHome: string, roomId: string): {
  room: BotRoomRow;
  members: string[];
  messages: BotRoomMessageRow[];
  handoffs: BotRoomHandoffRow[];
} {
  return withBotsDb(botsHome, db => {
    const room = db.query<BotRoomRow, [string]>("SELECT * FROM bot_rooms WHERE id = ?").get(roomId);
    if (!room) throw new Error(`Room '${roomId}' not found.`);
    const members = db
      .query<BotRoomMemberRow, [string]>("SELECT * FROM bot_room_members WHERE room_id = ? ORDER BY slug")
      .all(roomId)
      .map(m => m.slug);
    const messages = db
      .query<BotRoomMessageRow, [string]>("SELECT * FROM bot_room_messages WHERE room_id = ? ORDER BY sequence ASC")
      .all(roomId);
    const handoffs = db
      .query<BotRoomHandoffRow, [string]>("SELECT * FROM bot_room_handoffs WHERE room_id = ? ORDER BY source_seq ASC, created_at ASC")
      .all(roomId);
    return { room, members, messages, handoffs };
  });
}

export function removeRoom(botsHome: string, roomId: string): boolean {
  stopRoom(botsHome, roomId);
  return withBotsDb(botsHome, db => db.query("DELETE FROM bot_rooms WHERE id = ?").run(roomId).changes > 0);
}

/**
 * Atomic sequence-fenced Stop for a group room.
 * Messages with `sequence <= stopped_through_seq` are cancelled; future messages run normally.
 */
export function stopRoom(botsHome: string, roomId: string): { stoppedThroughSeq: number; cancelled: number } {
  const now = new Date().toISOString();
  const result = withBotsDb(botsHome, db => {
    const room = db.query<BotRoomRow, [string]>("SELECT * FROM bot_rooms WHERE id = ?").get(roomId);
    if (!room) return { stoppedThroughSeq: 0, cancelled: 0 };
    db.exec("SAVEPOINT sp_stop_room");
    try {
      const maxSeq =
        db
          .query<{ s: number | null }, [string]>("SELECT MAX(sequence) as s FROM bot_room_messages WHERE room_id = ?")
          .get(roomId)?.s ?? room.stopped_through_seq;
      const cutoff = Math.max(room.stopped_through_seq, maxSeq);
      db.query("UPDATE bot_rooms SET stopped_through_seq = ? WHERE id = ?").run(cutoff, roomId);
      db.query("UPDATE bot_room_members SET stopped_through_seq = ? WHERE room_id = ?").run(cutoff, roomId);
      const upd = db
        .query(
          "UPDATE bot_room_handoffs SET status = 'cancelled_by_stop', updated_at = ? WHERE room_id = ? AND source_seq <= ? AND status IN ('queued', 'running')",
        )
        .run(now, roomId, cutoff);
      requestDbTurnStop(db, { roomId });
      db.exec("RELEASE sp_stop_room");
      return { stoppedThroughSeq: cutoff, cancelled: upd.changes };
    } catch (err) {
      db.exec("ROLLBACK TO sp_stop_room; RELEASE sp_stop_room");
      throw err;
    }
  });

  const controllers = activeRoomControllers.get(roomId);
  if (controllers) {
    for (const ac of controllers) ac.abort(new Error(`Room '${roomId}' stopped.`));
    activeRoomControllers.delete(roomId);
  }
  return result;
}

/**
 * Reserve hand-offs atomically inside a SQLite `SAVEPOINT`. Duplicate `(room_id, source_seq, to_bot)`
 * inserts are ignored cleanly so replays never duplicate work.
 */
export function reserveRoomHandoffs(
  botsHome: string,
  input: {
    roomId: string;
    sourceSeq: number;
    targets: readonly string[];
    rootHumanSeq: number;
    nextHop: number;
    maxHops: number;
    maxTurns: number;
  },
): BotRoomHandoffRow[] {
  const now = new Date().toISOString();
  return withBotsDb(botsHome, db => {
    db.exec("SAVEPOINT sp_reserve_handoffs");
    const created: BotRoomHandoffRow[] = [];
    try {
      let turnCount =
        db
          .query<{ c: number }, [string, number]>(
            "SELECT COUNT(*) as c FROM bot_room_handoffs WHERE room_id = ? AND root_human_seq = ? AND status IN ('queued', 'running', 'done', 'quiet')",
          )
          .get(input.roomId, input.rootHumanSeq)?.c ?? 0;

      for (const target of input.targets) {
        const exists = db
          .query<{ id: string }, [string, number, string]>(
            "SELECT id FROM bot_room_handoffs WHERE room_id = ? AND source_seq = ? AND to_bot = ?",
          )
          .get(input.roomId, input.sourceSeq, target);
        if (exists) continue;

        const capped = input.nextHop > input.maxHops || turnCount >= input.maxTurns;
        const status = capped ? "capped" : "queued";
        const errText = capped
          ? input.nextHop > input.maxHops
            ? `hop cap (${input.maxHops}) reached`
            : `turn budget (${input.maxTurns}) reached`
          : null;
        const id = `ho-${crypto.randomUUID().slice(0, 10)}`;
        db.query(
          `INSERT INTO bot_room_handoffs (id, room_id, source_seq, to_bot, root_human_seq, hop, status, reply_seq, error, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
        ).run(id, input.roomId, input.sourceSeq, target, input.rootHumanSeq, input.nextHop, status, errText, now, now);
        if (!capped) turnCount++;
        const row = db.query<BotRoomHandoffRow, [string]>("SELECT * FROM bot_room_handoffs WHERE id = ?").get(id)!;
        created.push(row);
      }
      db.exec("RELEASE sp_reserve_handoffs");
      return created;
    } catch (err) {
      db.exec("ROLLBACK TO sp_reserve_handoffs; RELEASE sp_reserve_handoffs");
      throw err;
    }
  });
}

function reconcileStaleRoomHandoffs(db: import("bun:sqlite").Database, roomId: string, now: string): void {
  // Reconcile orphaned `running` hand-offs AND stale `queued` hand-offs past lease TTL (M4/N10).
  const staleRunning = db
    .query<BotRoomHandoffRow, [string]>("SELECT * FROM bot_room_handoffs WHERE room_id = ? AND status = 'running'")
    .all(roomId);
  for (const stale of staleRunning) {
    if (!hasActiveLease(db, `room-bot:${roomId}:${stale.to_bot}`)) {
      db.query("UPDATE bot_room_handoffs SET status = 'dead_mail', error = 'stale_lease_reaped', updated_at = ? WHERE id = ?").run(
        now,
        stale.id,
      );
    }
  }
  const staleCutoff = new Date(Date.now() - ROOM_LEASE_TTL_MS).toISOString();
  const staleQueued = db
    .query<BotRoomHandoffRow, [string, string]>(
      "SELECT * FROM bot_room_handoffs WHERE room_id = ? AND status = 'queued' AND created_at < ?",
    )
    .all(roomId, staleCutoff);
  for (const stale of staleQueued) {
    if (!hasActiveLease(db, `room-bot:${roomId}:${stale.to_bot}`)) {
      db.query("UPDATE bot_room_handoffs SET status = 'dead_mail', error = 'stale_queued_reaped', updated_at = ? WHERE id = ?").run(
        now,
        stale.id,
      );
    }
  }
}

async function claimNextRoomHandoff(
  botsHome: string,
  roomId: string,
  initialSequence: number,
): Promise<
  | null
  | { kind: "cancelled" }
  | { kind: "dead_mail" }
  | { kind: "run"; handoff: BotRoomHandoffRow; room: BotRoomRow; leaseKey: string }
> {
  const next = withBotsDb(botsHome, db => {
    const room = db.query<BotRoomRow, [string]>("SELECT * FROM bot_rooms WHERE id = ?").get(roomId);
    if (!room) return null;
    const candidate = db
      .query<BotRoomHandoffRow, [string, number]>(
        "SELECT * FROM bot_room_handoffs WHERE room_id = ? AND root_human_seq = ? AND status = 'queued' ORDER BY source_seq ASC, created_at ASC LIMIT 1",
      )
      .get(roomId, initialSequence);
    if (!candidate) return null;
    if (candidate.source_seq <= room.stopped_through_seq) {
      db.query("UPDATE bot_room_handoffs SET status = 'cancelled_by_stop', updated_at = ? WHERE id = ?").run(
        new Date().toISOString(),
        candidate.id,
      );
      return { kind: "cancelled" as const };
    }
    const leaseKey = `room-bot:${roomId}:${candidate.to_bot}`;
    if (!tryAcquireLease(db, leaseKey, ROOM_LEASE_TTL_MS)) {
      return { kind: "busy" as const, handoff: candidate, room };
    }
    db.query("UPDATE bot_room_handoffs SET status = 'running', updated_at = ? WHERE id = ?").run(
      new Date().toISOString(),
      candidate.id,
    );
    return { kind: "run" as const, handoff: candidate, room, leaseKey };
  });

  if (!next) return null;
  if (next.kind === "cancelled" || next.kind === "run") return next;

  // Retry briefly; on success RUN the hand-off instead of continuing past it (N6).
  for (let retry = 0; retry < 3; retry++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    const lk = `room-bot:${roomId}:${next.handoff.to_bot}`;
    const got = withBotsDb(botsHome, db => {
      if (!tryAcquireLease(db, lk, ROOM_LEASE_TTL_MS)) return false;
      db.query("UPDATE bot_room_handoffs SET status = 'running', updated_at = ? WHERE id = ?").run(
        new Date().toISOString(),
        next.handoff.id,
      );
      return true;
    });
    if (got) {
      return { kind: "run", handoff: next.handoff, room: next.room, leaseKey: lk };
    }
  }
  withBotsDb(botsHome, db => {
    db.query("UPDATE bot_room_handoffs SET status = 'dead_mail', error = 'bot_busy_lease_held', updated_at = ? WHERE id = ?").run(
      new Date().toISOString(),
      next.handoff.id,
    );
  });
  return { kind: "dead_mail" };
}

function formatRoomContext(botsHome: string, room: BotRoomRow, hop: number): string {
  const recentMsgs = withBotsDb(botsHome, db =>
    db
      .query<BotRoomMessageRow, [string, number]>(
        "SELECT * FROM bot_room_messages WHERE room_id = ? ORDER BY sequence DESC LIMIT ?",
      )
      .all(room.id, 16)
      .reverse(),
  );
  const transcript = recentMsgs.map(m => `[#${m.sequence} ${escapeRoomFence(m.sender)}]: ${escapeRoomFence(m.text)}`).join("\n");
  return [
    `<group-room id="${room.id}" name="${escapeRoomFence(room.name.replace(/"/g, "'"))}" hop="${hop}/${room.max_hops}">`,
    transcript,
    "</group-room>",
  ].join("\n");
}

export async function sendRoomMessage(
  botsHome: string,
  roomId: string,
  input: {
    sender?: string;
    text: string;
    env?: Record<string, string | undefined>;
    executor?: RunBotAskOptions["executor"];
  },
): Promise<{
  initialSequence: number;
  replies: Array<{ sender: string; sequence?: number; quiet: boolean; text: string }>;
  capped: number;
  deadMail: number;
  cancelled: number;
}> {
  const sender = input.sender?.trim() || "human";
  const snap = getRoomSnapshot(botsHome, roomId);
  const now = new Date().toISOString();

  const initialSequence = withBotsDb(botsHome, db => {
    reconcileStaleRoomHandoffs(db, roomId, now);
    const res = db
      .query(
        "INSERT INTO bot_room_messages (room_id, sender, text, root_human_seq, hop, created_at) VALUES (?, ?, ?, NULL, 0, ?)",
      )
      .run(roomId, sender, input.text, now);
    const seq = Number(res.lastInsertRowid);
    db.query("UPDATE bot_room_messages SET root_human_seq = ? WHERE sequence = ?").run(seq, seq);
    return seq;
  });

  const initialTargets = extractRoomMentions(input.text, snap.members, sender);
  reserveRoomHandoffs(botsHome, {
    roomId,
    sourceSeq: initialSequence,
    targets: initialTargets,
    rootHumanSeq: initialSequence,
    nextHop: 1,
    maxHops: snap.room.max_hops,
    maxTurns: snap.room.max_turns,
  });

  const replies: Array<{ sender: string; sequence?: number; quiet: boolean; text: string }> = [];
  let deadMail = 0;
  let cancelled = 0;

  // Sequentially drain queued hand-offs (at most one active turn per bot).
  while (true) {
    const activeNext = await claimNextRoomHandoff(botsHome, roomId, initialSequence);
    if (!activeNext) break;
    if (activeNext.kind === "cancelled") {
      cancelled++;
      continue;
    }
    if (activeNext.kind === "dead_mail") {
      deadMail++;
      continue;
    }

    const { handoff, room, leaseKey } = activeNext;
    const roomContext = formatRoomContext(botsHome, room, handoff.hop);

    const ac = new AbortController();
    const unregister = registerRoomController(roomId, ac);
    try {
      const botRes = await runBotAsk({
        slug: handoff.to_bot,
        prompt: `Respond to the latest message mentioning @${handoff.to_bot} in room '${room.name}'. If no reply is needed, return NO_REPLY.`,
        extraContext: roomContext,
        chatId: `room-${roomId}-${handoff.to_bot}`,
        roomMode: true,
        roomId,
        botsHome,
        env: input.env,
        signal: ac.signal,
        executor: input.executor,
      });

      const currentRoom = withBotsDb(botsHome, db =>
        db.query<BotRoomRow, [string]>("SELECT * FROM bot_rooms WHERE id = ?").get(roomId),
      );
      if (ac.signal.aborted || (currentRoom && handoff.source_seq <= currentRoom.stopped_through_seq)) {
        withBotsDb(botsHome, db => {
          db.query("UPDATE bot_room_handoffs SET status = 'cancelled_by_stop', updated_at = ? WHERE id = ?").run(
            new Date().toISOString(),
            handoff.id,
          );
        });
        cancelled++;
        continue;
      }

      if (botRes.quiet || isQuietReply(botRes.reply)) {
        withBotsDb(botsHome, db => {
          db.query("UPDATE bot_room_handoffs SET status = 'quiet', updated_at = ? WHERE id = ?").run(
            new Date().toISOString(),
            handoff.id,
          );
        });
        replies.push({ sender: handoff.to_bot, quiet: true, text: "NO_REPLY" });
        continue;
      }

      const replySeq = withBotsDb(botsHome, db => {
        const ts = new Date().toISOString();
        const ins = db
          .query(
            "INSERT INTO bot_room_messages (room_id, sender, text, root_human_seq, hop, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(roomId, handoff.to_bot, botRes.reply, initialSequence, handoff.hop, ts);
        const seq = Number(ins.lastInsertRowid);
        db.query("UPDATE bot_room_handoffs SET status = 'done', reply_seq = ?, updated_at = ? WHERE id = ?").run(
          seq,
          ts,
          handoff.id,
        );
        return seq;
      });
      replies.push({ sender: handoff.to_bot, sequence: replySeq, quiet: false, text: botRes.reply });

      const followUps = extractRoomMentions(botRes.reply, snap.members, handoff.to_bot);
      if (followUps.length > 0) {
        reserveRoomHandoffs(botsHome, {
          roomId,
          sourceSeq: replySeq,
          targets: followUps,
          rootHumanSeq: initialSequence,
          nextHop: handoff.hop + 1,
          maxHops: room.max_hops,
          maxTurns: room.max_turns,
        });
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const roomNow = withBotsDb(botsHome, db =>
        db.query<BotRoomRow, [string]>("SELECT * FROM bot_rooms WHERE id = ?").get(roomId),
      );
      // Treat cross-process stop cutoff as cancelled_by_stop instead of dead_mail (R10).
      const isCancelled =
        ac.signal.aborted ||
        (roomNow !== null && handoff.source_seq <= roomNow.stopped_through_seq) ||
        /turn stopped by request/i.test(errMsg);
      withBotsDb(botsHome, db => {
        db.query("UPDATE bot_room_handoffs SET status = ?, error = ?, updated_at = ? WHERE id = ?").run(
          isCancelled ? "cancelled_by_stop" : "dead_mail",
          errMsg,
          new Date().toISOString(),
          handoff.id,
        );
      });
      if (isCancelled) cancelled++;
      else deadMail++;
    } finally {
      unregister();
      try {
        withBotsDb(botsHome, db => releaseLease(db, leaseKey));
      } catch {
        /* ignore */
      }
    }
  }

  const capped = withBotsDb(botsHome, db =>
    db
      .query<{ c: number }, [string, number]>(
        "SELECT COUNT(*) as c FROM bot_room_handoffs WHERE room_id = ? AND root_human_seq = ? AND status = 'capped'",
      )
      .get(roomId, initialSequence)?.c ?? 0,
  );

  return { initialSequence, replies, capped, deadMail, cancelled };
}

export async function runRoomCommand(
  args: string[],
  opts: { botsHome: string; prefix: string; env: Record<string, string | undefined> },
): Promise<BotsActionResult> {
  const sub = (args[0] ?? "list").toLowerCase();

  if (sub === "list" || sub === "ls") {
    const rooms = listRooms(opts.botsHome);
    if (rooms.length === 0) return { lines: ["No group rooms yet."], json: { rooms: [] } };
    return {
      lines: rooms.map(r => `${r.id}\t${r.name}\tmembers=${r.members.join(",")}\tmsgs=${r.messageCount}\thops=${r.max_hops}\tturns=${r.max_turns}`),
      json: { rooms },
    };
  }

  if (sub === "create" || sub === "new") {
    const cfg = await readGlobalConfig();
    const name = args[1];
    let members: string[] = [];
    let maxHops = cfg.bots?.room?.maxHops;
    let maxTurns = cfg.bots?.room?.maxTurns;
    for (let i = 2; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--members" || a === "--bots") {
        members = (args[++i] ?? "").split(",").map(s => s.trim()).filter(Boolean);
      } else if (a.startsWith("--members=")) {
        members = a.slice("--members=".length).split(",").map(s => s.trim()).filter(Boolean);
      } else if (a === "--max-hops") {
        maxHops = Number(args[++i]);
      } else if (a === "--max-turns") {
        maxTurns = Number(args[++i]);
      }
    }
    if (maxHops !== undefined) maxHops = Math.min(20, Math.max(1, Math.floor(maxHops)));
    if (maxTurns !== undefined) maxTurns = Math.min(64, Math.max(1, Math.floor(maxTurns)));
    if (!name || members.length === 0) {
      throw new Error(`Usage: ${opts.prefix} room create <name> --members <slug1,slug2> [--max-hops 4] [--max-turns 12]`);
    }
    for (const slug of members) await readBot(opts.botsHome, slug);
    const room = createRoom(opts.botsHome, { name, members, maxHops, maxTurns });
    return {
      lines: [`Created room '${room.id}' (${room.name}) with members: ${members.join(", ")} (maxHops=${room.max_hops}, maxTurns=${room.max_turns})`],
      json: { ok: true, room, members },
    };
  }

  if (sub === "show") {
    const roomId = args[1];
    if (!roomId) throw new Error(`Usage: ${opts.prefix} room show <roomId>`);
    const snap = getRoomSnapshot(opts.botsHome, roomId);
    const lines = [
      `=== Room: ${snap.room.id} (${snap.room.name}) ===`,
      `members: ${snap.members.join(", ")} | stoppedThroughSeq=${snap.room.stopped_through_seq} | maxHops=${snap.room.max_hops} | maxTurns=${snap.room.max_turns}`,
      `messages (${snap.messages.length}):`,
      ...snap.messages.slice(-20).map(m => `  [#${m.sequence} ${m.sender} hop=${m.hop}] ${m.text}`),
    ];
    return { lines, json: snap };
  }

  if (sub === "send") {
    const roomId = args[1];
    const text = args.slice(2).join(" ").trim();
    if (!roomId || !text) throw new Error(`Usage: ${opts.prefix} room send <roomId> "<message with @slug>"`);
    const res = await sendRoomMessage(opts.botsHome, roomId, { sender: "human", text, env: opts.env });
    const lines = [
      `Sent message #${res.initialSequence} to room '${roomId}'.`,
      ...res.replies.map(r => (r.quiet ? `  [${r.sender}] (NO_REPLY)` : `  [#${r.sequence} ${r.sender}] ${r.text}`)),
      ...(res.capped > 0 ? [`  (${res.capped} hand-off(s) stopped by hop/turn cap)`] : []),
      ...(res.deadMail > 0 ? [`  (${res.deadMail} hand-off(s) failed → dead_mail)`] : []),
      ...(res.cancelled > 0 ? [`  (${res.cancelled} hand-off(s) cancelled by Stop)`] : []),
    ];
    return { lines, json: res };
  }

  if (sub === "stop") {
    const roomId = args[1];
    if (!roomId) throw new Error(`Usage: ${opts.prefix} room stop <roomId>`);
    const res = stopRoom(opts.botsHome, roomId);
    return {
      lines: [`Stopped room '${roomId}' through seq #${res.stoppedThroughSeq} (${res.cancelled} hand-off(s) cancelled).`],
      json: { ok: true, ...res },
    };
  }

  if (sub === "remove" || sub === "rm") {
    const roomId = args[1];
    if (!roomId) throw new Error(`Usage: ${opts.prefix} room remove <roomId>`);
    const ok = removeRoom(opts.botsHome, roomId);
    return { lines: [ok ? `Removed room '${roomId}'.` : `Room '${roomId}' not found.`], json: { ok, roomId }, exitCode: ok ? 0 : 1 };
  }

  throw new Error(`Unknown room action '${sub}'. Expected create | list | show | send | stop | remove.`);
}
