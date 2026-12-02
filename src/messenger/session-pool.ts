import type { MessengerActivityReporter, MessengerTurnInput } from "./types";
import { isRecord, MessengerProviderLimitError, MessengerUnverifiedReplyError } from "./types";

interface WorkerProcess {
	pid?: number;
	stdin: { write(data: string): unknown; flush(): unknown; end(): unknown };
	stdout: ReadableStream<Uint8Array>;
	stderr: ReadableStream<Uint8Array>;
	exited: Promise<number>;
	kill(signal?: number | NodeJS.Signals): void;
	/** Private IPC channel; present only on workers spawned with `ipc`. */
	send?(message: unknown): unknown;
}

interface Pending {
	resolve(text: string): void;
	reject(error: Error): void;
	report?: MessengerActivityReporter;
	result?: string;
	/** The result is not a completed answer: an UNVERIFIED-marked one, or a provider-limit notice. The
	 *  turn rejects with it while the worker keeps serving. */
	rejectAs?: "unverified" | "limited";
	written?: boolean;
}

interface Worker {
	key: string;
	child: WorkerProcess;
	exit: Promise<number>;
	policyKey?: string;
	pending?: Pending;
	lastUsed: number;
	dead: boolean;
	forceSent?: boolean;
	exited?: boolean;
	processExited?: boolean;
	exitSettled?: boolean;
	cleanupNonce?: string;
	cleanupGone?: boolean;
	cleanupError?: Error;
	idleTimer?: ReturnType<typeof setTimeout>;
	exitTimer?: ReturnType<typeof setTimeout>;
	/** Diagnostic lines already forwarded for this worker. */
	diagnostics: number;
}

/** Resident sessions the pool keeps, and the number of turns it runs at once. */
export const MESSENGER_SESSION_LIMIT = 8;

/** Operator-visible worker stderr is bounded per worker so a chatty worker cannot flood the gateway log. */
export const MESSENGER_WORKER_DIAGNOSTIC_LINES = 20;
const MAX_DIAGNOSTIC_LINE_LENGTH = 300;
const MAX_QUARANTINED_KEYS = 1024;
const QUARANTINE_TTL_MS = 15 * 60_000;

export interface MessengerSessionPool {
	turn(key: string, command: string[], cwd: string, env: Record<string, string>, input: MessengerTurnInput, signal: AbortSignal, report?: MessengerActivityReporter, policyKey?: string): Promise<string>;
	stop(key: string): Promise<void>;
	close(): Promise<void>;
}

export interface MessengerSessionPoolOptions {
	requireSandboxCleanup?: boolean;
	/**
	 * Receives bounded, non-protocol worker stderr lines and abnormal exits for the operator log. Worker
	 * environments carry no platform tokens, and the conversation key is a route digest, never message text.
	 */
	onDiagnostic?: (key: string, line: string) => void;
	/** Optional orphan reaper callback for worker cleanup verification. */
	reapOrphans?: (workerEnv: Readonly<Record<string, string>>) => Promise<boolean>;
}

/** One printable, bounded line: control characters collapse to spaces. */
function diagnosticLine(text: string): string {
	const line = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
	return line.length > MAX_DIAGNOSTIC_LINE_LENGTH ? `${line.slice(0, MAX_DIAGNOSTIC_LINE_LENGTH - 1)}…` : line;
}

export function createMessengerSessionPool(spawn: typeof Bun.spawn = Bun.spawn, limit = MESSENGER_SESSION_LIMIT, idleTimeoutMs = 10 * 60_000, shutdownTimeoutMs = 5_000, options: MessengerSessionPoolOptions = {}): MessengerSessionPool {
	const workers = new Map<string, Worker>();
	const allWorkers = new Map<Worker, string>();
	const exits = new Map<Promise<number>, Worker>();
	const retiring = new Map<string, Promise<number>>();
	const keyTails = new Map<string, Promise<void>>();
	const keySignals = new Map<string, AbortController>();
	const stops = new Map<string, Promise<void>>();
	const quarantined = new Map<string, { error: Error; at: number }>();
	let cleanupFailure: Error | undefined;
	const requireSandboxCleanup = options.requireSandboxCleanup === true;
	const onDiagnostic = options.onDiagnostic;
	const reapOrphans = options.reapOrphans;
	const incomplete = (detail: string) => new Error(`REVOKE_INCOMPLETE: ${detail}`);

	function getQuarantined(key: string): Error | undefined {
		const entry = quarantined.get(key);
		if (!entry) return undefined;
		if (Date.now() - entry.at >= QUARANTINE_TTL_MS) {
			quarantined.delete(key);
			return undefined;
		}
		quarantined.delete(key);
		quarantined.set(key, entry);
		return entry.error;
	}

	function quarantine(key: string, error: Error): void {
		const now = Date.now();
		for (const [k, entry] of quarantined) {
			if (now - entry.at >= QUARANTINE_TTL_MS) quarantined.delete(k);
		}
		quarantined.delete(key);
		quarantined.set(key, { error, at: now });
		while (quarantined.size > MAX_QUARANTINED_KEYS) {
			const oldest = quarantined.keys().next().value;
			if (oldest === undefined) break;
			quarantined.delete(oldest);
		}
	}

	let closed = false;
	const closedSignal = new AbortController();

	let tick = 0;
	let admitted = 0;
	const waiting: Array<() => void> = [];

	function admit(signal: AbortSignal): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			const grant = () => { cleanup(); resolve(); };
			const abort = () => {
				const index = waiting.indexOf(grant);
				if (index >= 0) waiting.splice(index, 1);
				cleanup();
				reject(new Error("Messenger request aborted"));
			};
			const cleanup = () => { signal.removeEventListener("abort", abort); closedSignal.signal.removeEventListener("abort", abort); };
			signal.addEventListener("abort", abort, { once: true });
			closedSignal.signal.addEventListener("abort", abort, { once: true });
			waiting.push(grant);
		});
	}

	function release() {
		const next = waiting.shift();
		if (next) next(); else admitted--;
	}

	function forceKill(worker: Worker) {
		if (worker.forceSent) return;
		try { worker.child.kill("SIGKILL"); worker.forceSent = true; } catch { /* Retry on shutdown if termination failed. */ }
	}

	function retire(key: string, worker: Worker, preservePending = false) {
		if (!preservePending) {
			worker.pending?.reject(new Error("Messenger worker stopped"));
			worker.pending = undefined;
		}
		if (worker.dead) return;
		worker.dead = true;
		if (workers.get(key) === worker) workers.delete(key);
		if (!worker.cleanupNonce) allWorkers.delete(worker);
		if (!worker.exitSettled && (!worker.exited || worker.cleanupNonce)) {
			retiring.set(key, worker.exit);
			const clearRetiring = () => { if (retiring.get(key) === worker.exit) retiring.delete(key); };
			void worker.exit.then(clearRetiring, clearRetiring);
		}
		if (worker.idleTimer) clearTimeout(worker.idleTimer);
		if (worker.exitTimer) clearTimeout(worker.exitTimer);
		worker.idleTimer = undefined;
		if (!worker.exited && !worker.processExited) {
			if (worker.cleanupNonce) {
				const channel = worker.child.send;
				if (typeof channel !== "function") {
					worker.cleanupError = incomplete("worker shutdown channel unavailable");
				} else {
					try {
						const sent = channel.call(worker.child, { type: "jeo_messenger_shutdown", nonce: worker.cleanupNonce });
						if (sent && typeof (sent as PromiseLike<unknown>).then === "function") {
							void (sent as PromiseLike<unknown>).then(undefined, error => { worker.cleanupError = incomplete(`worker shutdown request failed: ${String(error)}`); });
						}
					} catch (error) { worker.cleanupError = incomplete(`worker shutdown request failed: ${String(error)}`); }
				}
			} else {
				try { worker.child.kill(); }
				catch (error) { worker.cleanupError = incomplete(`worker termination failed: ${String(error)}`); }
			}
			if (!worker.cleanupNonce) {
				const force = setTimeout(() => forceKill(worker), shutdownTimeoutMs);
				force.unref();
				void worker.exit.then(() => clearTimeout(force), () => clearTimeout(force));
			}
		}
	}

	function finishTurn(key: string, worker: Worker, pending: Pending) {
		if (worker.pending !== pending || !pending.written || pending.result === undefined) return;
		clearTimeout(worker.exitTimer);
		worker.exitTimer = undefined;
		worker.pending = undefined;
		if (worker.exited || worker.dead) {
			retire(key, worker);
		} else {
			worker.lastUsed = ++tick;
			worker.idleTimer = setTimeout(() => retire(key, worker), idleTimeoutMs);
			worker.idleTimer.unref();
		}
		if (pending.rejectAs === "unverified") pending.reject(new MessengerUnverifiedReplyError(pending.result));
		else if (pending.rejectAs === "limited") pending.reject(new MessengerProviderLimitError(pending.result));
		else pending.resolve(pending.result);
	}

	async function readLines(stream: ReadableStream<Uint8Array>, handle: (line: string) => void) {
		const reader = stream.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		try {
			while (true) {
				const chunk = await reader.read();
				if (chunk.done) break;
				buffer += decoder.decode(chunk.value, { stream: true });
				if (buffer.length > 1_000_000) throw new Error("Messenger worker output too large");
				const lines = buffer.split("\n");
				buffer = lines.pop() ?? "";
				for (const line of lines) handle(line);
			}
		} finally { reader.releaseLock(); }
	}

	function waitForExit(exit: Promise<number>, signal: AbortSignal, capacity = false): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			const abort = () => { cleanup(); reject(new Error("Messenger request aborted")); };
			const unavailable = () => new Error("Messenger worker capacity unavailable while another session is being cleaned up");
			const timer = setTimeout(() => { cleanup(); reject(capacity ? unavailable() : requireSandboxCleanup ? incomplete("previous worker cleanup is still pending") : new Error("Messenger worker did not exit")); }, shutdownTimeoutMs * 2);
			const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); closedSignal.signal.removeEventListener("abort", abort); };
			signal.addEventListener("abort", abort, { once: true });
			closedSignal.signal.addEventListener("abort", abort, { once: true });
			if (signal.aborted || closed) { abort(); return; }
			void exit.then(() => { cleanup(); resolve(); }, error => { cleanup(); reject(capacity ? unavailable() : requireSandboxCleanup ? incomplete(`previous worker cleanup failed: ${String(error)}`) : new Error("Messenger worker exit could not be confirmed")); });
		});
	}

	async function start(key: string, command: string[], cwd: string, env: Record<string, string>, signal: AbortSignal, policyKey?: string): Promise<Worker> {
		const workerEnv = { ...env };
		delete workerEnv.JEO_MESSENGER_SHUTDOWN_NONCE;
		const cleanupNonce = requireSandboxCleanup ? crypto.randomUUID() : undefined;
		while (workers.size + [...allWorkers.keys()].filter(worker => worker.cleanupNonce && workers.get(worker.key) !== worker).length >= limit) {
			if (closed || signal.aborted) throw new Error("Messenger request aborted");
			const idle = [...workers.entries()].filter(([, worker]) => !worker.pending).sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
			if (!idle) {
				const retiringWorker = [...allWorkers.keys()].find(worker => worker.dead && worker.cleanupNonce);
				if (!retiringWorker) throw new Error("Messenger worker capacity reached");
				await waitForExit(retiringWorker.exit, signal, true);
				continue;
			}
			retire(idle[0], idle[1]);
			if (idle[1].cleanupNonce) await waitForExit(idle[1].exit, signal, true);
		}
		if (closed || signal.aborted) throw new Error("Messenger request aborted");
		if (cleanupNonce) workerEnv.JEO_MESSENGER_SHUTDOWN_NONCE = cleanupNonce;
		const spawnOptions = { cwd, env: workerEnv, stdin: "pipe", stdout: "pipe", stderr: "pipe", ...(cleanupNonce ? { ipc() {}, serialization: "json" } : {}) };
		const child = spawn(command, spawnOptions as never) as unknown as WorkerProcess;
		const cleanup = Promise.withResolvers<number>();
		const worker: Worker = { key, child, exit: cleanupNonce ? cleanup.promise : child.exited, cleanupNonce, policyKey, lastUsed: ++tick, dead: false, diagnostics: 0 };
		const diagnose = (text: string): void => {
			if (!onDiagnostic || worker.diagnostics > MESSENGER_WORKER_DIAGNOSTIC_LINES) return;
			const line = diagnosticLine(text);
			if (!line) return;
			worker.diagnostics++;
			try { onDiagnostic(key, worker.diagnostics > MESSENGER_WORKER_DIAGNOSTIC_LINES ? "further worker output suppressed" : line); }
			catch { /* The operator log never affects the turn. */ }
		};
		void child.exited.then(code => {
			worker.processExited = true;
			if (code !== 0 || worker.pending) diagnose(`worker exited with code ${code}${worker.pending ? " during a turn" : ""}`);
		}, () => {});
		exits.set(worker.exit, worker);
		void worker.exit.then(() => {
			worker.exitSettled = true;
			exits.delete(worker.exit);
			allWorkers.delete(worker);
		}, reason => {
			worker.exitSettled = true;
			if (worker.processExited || !cleanupNonce) {
				exits.delete(worker.exit);
				allWorkers.delete(worker);
			}
			if (cleanupNonce) {
				const failure = reason instanceof Error ? reason : incomplete(String(reason));
				quarantine(key, failure);
				cleanupFailure ??= failure;
			} else if (!worker.processExited) {
				quarantine(key, new Error("Messenger worker exit could not be confirmed"));
			}
		});
		workers.set(key, worker);
		allWorkers.set(worker, key);
		const stdoutDone = readLines(child.stdout, line => {
			const pending = worker.pending;
			if (!pending) return;
			if (line === "JEO_MESSENGER_ERROR") { retire(key, worker); return; }
			const rejectAs = line.startsWith("JEO_MESSENGER_UNVERIFIED ") ? "unverified" as const
				: line.startsWith("JEO_MESSENGER_LIMIT ") ? "limited" as const
				: undefined;
			if (rejectAs) {
				try {
					const text: unknown = JSON.parse(line.slice(line.indexOf(" ") + 1));
					if (typeof text !== "string" || !text.trim()) throw new Error("Invalid response");
					pending.result = text;
					pending.rejectAs = rejectAs;
					finishTurn(key, worker, pending);
				} catch { retire(key, worker); }
				return;
			}
			if (!line.startsWith("JEO_MESSENGER_RESULT ")) return;
			try {
				const text: unknown = JSON.parse(line.slice("JEO_MESSENGER_RESULT ".length));
				if (typeof text !== "string" || !text.trim()) throw new Error("Invalid response");
				pending.result = text;
				finishTurn(key, worker, pending);
			} catch { retire(key, worker); }
		}).catch(() => retire(key, worker));
		const stderrDone = readLines(child.stderr, line => {
			if (cleanupNonce && line.startsWith("JEO_MESSENGER_SHUTDOWN_ACK ")) {
				try {
					const ack: unknown = JSON.parse(line.slice("JEO_MESSENGER_SHUTDOWN_ACK ".length));
					if (isRecord(ack) && ack.nonce === cleanupNonce && typeof ack.gone === "boolean") {
						worker.cleanupGone = ack.gone === true;
						worker.cleanupError = worker.cleanupGone ? undefined : incomplete("worker supervisor cleanup failed");
					}
				} catch { /* Unauthenticated or malformed output is never cleanup proof. */ }
				return;
			}
			if (line.startsWith("JEO_MESSENGER_ACTIVITY ")) {
				const activityText = line.slice("JEO_MESSENGER_ACTIVITY ".length).trim();
				if (activityText) worker.pending?.report?.(activityText);
			} else if (line === "JEO_MESSENGER_STEP") {
				worker.pending?.report?.("Working on your request");
			} else diagnose(line);
		}).catch(() => retire(key, worker));
		if (cleanupNonce) {
			void Promise.all([child.exited, stderrDone, stdoutDone]).then(async ([code]) => {
				const reaped = worker.cleanupGone || !reapOrphans ? false : await reapOrphans(env).catch(() => false);
				if (worker.cleanupGone || reaped) cleanup.resolve(code);
				else cleanup.reject(worker.cleanupError ?? incomplete("worker exited without supervisor cleanup acknowledgement"));
			}, error => cleanup.reject(incomplete(`worker exit could not be verified: ${String(error)}`)));
		}
		void worker.exit.then(() => {
			worker.exited = true;
			if (worker.dead) return;
			if (workers.get(key) === worker) workers.delete(key);
			worker.exitTimer = setTimeout(() => retire(key, worker), shutdownTimeoutMs);
			worker.exitTimer.unref();
			void stdoutDone.then(() => {
				if (!worker.pending?.result || worker.pending.written) retire(key, worker);
			});
		}, () => retire(key, worker));
		return worker;
	}

	function turn(key: string, command: string[], cwd: string, env: Record<string, string>, input: MessengerTurnInput, signal: AbortSignal, report?: MessengerActivityReporter, policyKey?: string): Promise<string> {
		const blocked = getQuarantined(key);
		if (blocked) return Promise.reject(blocked);
		if (closed || signal.aborted || stops.has(key)) return Promise.reject(new Error("Messenger request aborted"));
		let keySignal = keySignals.get(key);
		if (!keySignal) { keySignal = new AbortController(); keySignals.set(key, keySignal); }
		signal = AbortSignal.any([signal, keySignal.signal]);
		const run = () => runTurn(key, command, cwd, env, input, signal, report, policyKey).finally(release);
		const admitRun = () => {
			if (closed || signal.aborted) return Promise.reject(new Error("Messenger request aborted"));
			if (admitted < limit && waiting.length === 0) {
				admitted++;
				return run();
			}
			return admit(signal).then(run);
		};
		const previous = keyTails.get(key);
		const result = previous ? waitForTurn(previous, signal).then(admitRun) : admitRun();
		const settled = result.then(() => undefined, () => undefined);
		const tail: Promise<void> = previous ? Promise.all([previous, settled]).then(() => undefined) : settled;
		keyTails.set(key, tail);
		void tail.then(() => { if (keyTails.get(key) === tail) { keyTails.delete(key); if (keySignals.get(key) === keySignal) keySignals.delete(key); } });
		return result;
	}

	function waitForTurn(previous: Promise<void>, signal: AbortSignal): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			const abort = () => { cleanup(); reject(new Error("Messenger request aborted")); };
			const cleanup = () => { signal.removeEventListener("abort", abort); closedSignal.signal.removeEventListener("abort", abort); };
			signal.addEventListener("abort", abort, { once: true });
			closedSignal.signal.addEventListener("abort", abort, { once: true });
			if (signal.aborted || closed) { abort(); return; }
			void previous.then(() => { cleanup(); resolve(); });
		});
	}

	async function runTurn(key: string, command: string[], cwd: string, env: Record<string, string>, input: MessengerTurnInput, signal: AbortSignal, report?: MessengerActivityReporter, policyKey?: string): Promise<string> {
		if (closed || signal.aborted) throw new Error("Messenger request aborted");
		const blocked = getQuarantined(key);
		if (blocked) throw blocked;
		for (;;) {
			const existing = workers.get(key);
			if (existing && existing.policyKey !== policyKey) {
				if (existing.pending) throw new Error("Messenger conversation is already active");
				retire(key, existing);
			}
			const previousExit = retiring.get(key);
			if (!previousExit) break;
			await waitForExit(previousExit, signal);
		}
		if (closed || signal.aborted) throw new Error("Messenger request aborted");
		if ([...allWorkers].some(([worker, workerKey]) => workerKey === key && worker.pending)) {
			throw new Error("Messenger conversation is already active");
		}
		const worker = workers.get(key) ?? await start(key, command, cwd, env, signal, policyKey);
		if (closed || signal.aborted || worker.dead) {
			retire(key, worker);
			throw new Error("Messenger worker stopped");
		}
		if (worker.pending) throw new Error("Messenger conversation is already active");
		if (worker.idleTimer) clearTimeout(worker.idleTimer);
		worker.idleTimer = undefined;
		return await new Promise<string>((resolve, reject) => {
			const abort = () => retire(key, worker);
			const cleanup = () => signal.removeEventListener("abort", abort);
			const pending: Pending = { resolve: value => { cleanup(); resolve(value); }, reject: error => { cleanup(); reject(error); }, report };
			worker.pending = pending;
			signal.addEventListener("abort", abort, { once: true });
			if (signal.aborted) { abort(); return; }
			void (async () => {
				const payload = typeof input === "string" ? input : input.images?.length ? { text: input.text, images: input.images } : input.text;
				await worker.child.stdin.write(`${JSON.stringify(payload)}\n`);
				if (!worker.dead) await worker.child.stdin.flush();
				pending.written = true;
				finishTurn(key, worker, pending);
			})().catch(() => retire(key, worker));
		});
	}

	function stop(key: string): Promise<void> {
		const previous = stops.get(key);
		if (previous) return previous;
		keySignals.get(key)?.abort();
		const stopping = (async () => {
			const owned = [...exits.values()].filter(worker => worker.key === key);
			for (const worker of owned) retire(key, worker);
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					Promise.all(owned.map(worker => worker.exit)),
					new Promise<never>((_, reject) => { timer = setTimeout(() => reject(incomplete("worker cleanup is still pending; key quarantined")), shutdownTimeoutMs * 2); }),
				]);
				const existingQuarantine = getQuarantined(key);
				if (existingQuarantine) throw existingQuarantine;
			} catch (error) {
				const failure = incomplete(`worker cleanup failed; key quarantined: ${error instanceof Error ? error.message : "unknown failure"}`);
				quarantine(key, failure);
				throw failure;
			} finally { clearTimeout(timer); }
		})();
		stops.set(key, stopping);
		const cleanupStop = () => {
			if (stops.get(key) === stopping) stops.delete(key);
			if (keySignals.get(key)?.signal.aborted) keySignals.delete(key);
		};
		void stopping.then(cleanupStop, cleanupStop);
		return stopping;
	}

	async function close() {
		closed = true;
		closedSignal.abort();
		for (const [worker, key] of allWorkers) retire(key, worker);
		const waitForExits = async () => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				return await Promise.race([
					Promise.allSettled([...exits.keys()]).then(results => {
						const failure = results.find(result => result.status === "rejected");
						if (failure?.status === "rejected" && requireSandboxCleanup) throw incomplete(`worker cleanup failed: ${String(failure.reason)}`);
						return true;
					}),
					new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), shutdownTimeoutMs); }),
				]);
			} finally { if (timer) clearTimeout(timer); }
		};
		if (await waitForExits()) {
			if (requireSandboxCleanup && cleanupFailure) throw cleanupFailure;
			return;
		}
		if (requireSandboxCleanup) throw incomplete("worker cleanup is still pending; cleanup owner retained");
		for (const worker of exits.values()) forceKill(worker);
		if (!(await waitForExits())) throw new Error("Messenger workers did not exit after forced termination");
	}

	return { turn, stop, close };
}
