import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createSession, loadSession } from "../src/agent/session";
import { AgyCliError, runAgyTurn } from "../src/agent/antigravity-cli";
import { runAgySessionTurn } from "../src/commands/launch/agy-turn";
import { createMessengerCliReply } from "../src/commands/messenger";
import { selectDiscordModel } from "../src/messenger/model-selection";
import type { MessengerConfig, MessengerMessage } from "../src/messenger/types";

const FIXTURE = path.join(import.meta.dir, "fixtures", "agy-fake-cli.ts");
const CLI = path.join(import.meta.dir, "../src/cli.ts");
const dirs: string[] = [];

afterEach(async () => {
	await Promise.all(dirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

function ndjson(...events: unknown[]): string[] {
	return events.map(event => `${JSON.stringify(event)}\n`);
}

function initEvent(conversationId: string, model = "gemini-4-argon-low"): unknown {
	return {
		event: "init",
		conversation_id: conversationId,
		init: { model, cwd: "/fixture", tools: [], permission_mode: "request-review" },
	};
}

function toolStepEvent(conversationId: string, stepIndex: number, toolName: string): unknown {
	return {
		event: "step_update",
		step_update: {
			conversation_id: conversationId,
			step_index: stepIndex,
			state: "DONE",
			step_type: "tool",
			tool_name: toolName,
		},
	};
}

function resultEvent(conversationId: string, response: string, model = "gemini-4-argon-low"): unknown {
	return {
		event: "result",
		result: {
			conversation_id: conversationId,
			status: "SUCCESS",
			response,
			model,
			num_turns: 1,
		},
	};
}

function streamFromText(text: string): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			if (text) controller.enqueue(new TextEncoder().encode(text));
			controller.close();
		},
	});
}

test("createMessengerCliReply omits raw tool flags when Discord selects an agy/* model", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "jeo-msg-agy-cmd-"));
	dirs.push(root);
	const workspace = path.join(root, "workspace");
	const sessionDir = path.join(root, "sessions");
	await fs.mkdir(workspace, { recursive: true });
	await fs.mkdir(sessionDir, { recursive: true });

	const commands: string[][] = [];
	const spawn = ((cmd: string[], spawnOpts?: { env?: Record<string, string> }) => {
		commands.push(cmd);
		const nonce = spawnOpts?.env?.JEO_MESSENGER_SHUTDOWN_NONCE;
		const ackLine = nonce ? `JEO_MESSENGER_SHUTDOWN_ACK ${JSON.stringify({ nonce, gone: true })}\n` : "";
		let resolveExit!: (code: number) => void;
		const exited = new Promise<number>(resolve => {
			resolveExit = resolve;
		});
		let pushStdout!: (line: string) => void;
		let closeStdout!: () => void;
		const stdout = new ReadableStream<Uint8Array>({
			start(controller) {
				pushStdout = (line: string) => controller.enqueue(new TextEncoder().encode(line));
				closeStdout = () => controller.close();
			},
		});
		let closeStderr!: () => void;
		const stderr = new ReadableStream<Uint8Array>({
			start(controller) {
				closeStderr = () => {
					if (ackLine) controller.enqueue(new TextEncoder().encode(ackLine));
					controller.close();
				};
			},
		});
		return {
			pid: 99999,
			stdin: {
				async write() {
					pushStdout(`JEO_MESSENGER_RESULT ${JSON.stringify("agy ok")}\n`);
				},
				async flush() {},
				async end() {},
			},
			stdout,
			stderr,
			exited,
			kill() {
				closeStdout();
				closeStderr();
				resolveExit(0);
			},
			send(msg: unknown) {
				if (typeof msg === "object" && msg !== null && (msg as { type?: string }).type === "jeo_messenger_shutdown") {
					closeStdout();
					closeStderr();
					resolveExit(0);
				}
			},
		};
	}) as unknown as typeof Bun.spawn;

	const config: MessengerConfig = {
		cwd: workspace,
		sessionDir,
		toolNames: ["read", "bash"],
		platforms: {
			discord: {
				tokenEnv: "JEO_DISCORD_BOT_TOKEN",
				allowedUserIds: ["user-1"],
				model: "agy/gemini-4-argon-low",
			},
		},
	};
	const message: MessengerMessage = {
		platform: "discord",
		accountId: "bot-1",
		channelId: "chan-1",
		senderId: "user-1",
		messageId: "msg-1",
		text: "hello agy",
		direct: true,
		mentioned: false,
	};

	const reply = createMessengerCliReply(config, spawn, async () => "agy/gemini-4-argon-low");
	try {
		const output = await reply(message, new AbortController().signal);
		expect(output).toBe("agy ok");
		expect(commands).toHaveLength(1);
		const cmd = commands[0]!;
		expect(cmd).toContain("--literal-worker");
		expect(cmd).toContain("--model");
		expect(cmd).toContain("agy/gemini-4-argon-low");
		expect(cmd).not.toContain("--tools");
		expect(cmd).not.toContain("--no-tools");
	} finally {
		await reply.close();
	}
});

test("literal-worker routes agy/* turns through agy CLI, emits activity, and resumes --conversation", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "jeo-msg-agy-worker-"));
	dirs.push(root);
	const workspace = path.join(root, "workspace");
	const configDir = path.join(root, "config");
	const sessionDir = path.join(root, "sessions");
	const binDir = path.join(root, "bin");
	for (const dir of [workspace, configDir, sessionDir, binDir]) await fs.mkdir(dir, { recursive: true });
	await fs.symlink(FIXTURE, path.join(binDir, "agy"));
	await fs.writeFile(path.join(configDir, "config.json"), JSON.stringify({ providers: {}, defaultModel: "openai/gpt-5" }));

	const id = "12345678-1234-4234-a234-123456789abc";
	await createSession(workspace, id, undefined, sessionDir, true);

	const convId = "conv-agy-worker-1";
	await fs.writeFile(
		path.join(workspace, "agy-fixture.json"),
		JSON.stringify({
			stdout: ndjson(initEvent(convId), toolStepEvent(convId, 1, "run_command"), resultEvent(convId, "turn 1 answer")),
		}),
	);

	const child = Bun.spawn(
		[
			process.execPath,
			CLI,
			"launch",
			"--print",
			"--no-tui",
			"--literal-worker",
			"--model",
			"agy/gemini-4-argon-low",
			"--resume",
			id,
			"--",
			"worker",
		],
		{
			cwd: workspace,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env: {
				...process.env,
				PATH: `${binDir}:${process.env.PATH ?? ""}`,
				JEO_CONFIG_DIR: configDir,
				JEO_SESSION_DIR: sessionDir,
				JEO_MESSENGER_FIXED_MODEL: "1",
				NO_COLOR: "1",
			},
		},
	);

	const stderrLines: string[] = [];
	const stderrDone = (async () => {
		const reader = child.stderr.getReader();
		const decoder = new TextDecoder();
		let buf = "";
		while (true) {
			const part = await reader.read();
			if (part.done) break;
			buf += decoder.decode(part.value, { stream: true });
			const lines = buf.split("\n");
			buf = lines.pop() ?? "";
			stderrLines.push(...lines.filter(Boolean));
		}
		if (buf.trim()) stderrLines.push(buf.trim());
	})();

	const reader = child.stdout.getReader();
	const decoder = new TextDecoder();
	let stdoutBuf = "";
	async function nextStdoutLine(): Promise<string> {
		for (;;) {
			const nl = stdoutBuf.indexOf("\n");
			if (nl >= 0) {
				const line = stdoutBuf.slice(0, nl);
				stdoutBuf = stdoutBuf.slice(nl + 1);
				return line;
			}
			const part = await reader.read();
			if (part.done) throw new Error(`unexpected EOF on stdout; buffered=${stdoutBuf}`);
			stdoutBuf += decoder.decode(part.value, { stream: true });
		}
	}

	try {
		await child.stdin.write(`${JSON.stringify("first discord prompt")}\n`);
		await child.stdin.flush();
		const line1 = await nextStdoutLine();
		expect(line1).toBe(`JEO_MESSENGER_RESULT ${JSON.stringify("turn 1 answer")}`);
		const firstObserved = JSON.parse(await fs.readFile(path.join(workspace, "agy-observed.json"), "utf8")) as { args: string[]; stdin: string };
		expect(firstObserved.args).not.toContain("--conversation");
		expect(firstObserved.args).toContain("--sandbox");
		expect(firstObserved.args).not.toContain("--dangerously-skip-permissions");

		await fs.writeFile(
			path.join(workspace, "agy-fixture.json"),
			JSON.stringify({
				stdout: ndjson(initEvent(convId), toolStepEvent(convId, 1, "view_file"), resultEvent(convId, "turn 2 answer")),
			}),
		);
		await child.stdin.write(`${JSON.stringify("second discord prompt")}\n`);
		await child.stdin.flush();
		const line2 = await nextStdoutLine();
		expect(line2).toBe(`JEO_MESSENGER_RESULT ${JSON.stringify("turn 2 answer")}`);

		const secondObserved = JSON.parse(await fs.readFile(path.join(workspace, "agy-observed.json"), "utf8")) as { args: string[]; stdin: string };
		expect(secondObserved.args).toContain("--conversation");
		expect(secondObserved.args).toContain(convId);

		await child.stdin.end();
		const exitCode = await child.exited;
		await stderrDone;
		expect(exitCode).toBe(0);
		expect(stderrLines.some(line => line.includes("JEO_MESSENGER_ACTIVITY agy tool: run_command"))).toBe(true);
		expect(stderrLines.some(line => line.includes("JEO_MESSENGER_ACTIVITY agy tool: view_file"))).toBe(true);

		const prevSessionDir = process.env.JEO_SESSION_DIR;
		process.env.JEO_SESSION_DIR = sessionDir;
		try {
			const saved = await loadSession(id, workspace);
			expect(saved.header.agy).toEqual({ conversationId: convId, messageCount: 4 });
		} finally {
			if (prevSessionDir === undefined) delete process.env.JEO_SESSION_DIR;
			else process.env.JEO_SESSION_DIR = prevSessionDir;
		}
	} finally {
		try { child.kill(); } catch {}
	}
}, 30_000);

test("literal-worker passes --dangerously-skip-permissions and omits --sandbox when JEO_AGY_DANGEROUSLY_SKIP_PERMISSIONS=1", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "jeo-msg-agy-turbo-"));
	dirs.push(root);
	const workspace = path.join(root, "workspace");
	const configDir = path.join(root, "config");
	const sessionDir = path.join(root, "sessions");
	const binDir = path.join(root, "bin");
	for (const dir of [workspace, configDir, sessionDir, binDir]) await fs.mkdir(dir, { recursive: true });
	await fs.symlink(FIXTURE, path.join(binDir, "agy"));
	await fs.writeFile(path.join(configDir, "config.json"), JSON.stringify({ providers: {}, defaultModel: "openai/gpt-5" }));

	const id = "22345678-1234-4234-a234-123456789abc";
	await createSession(workspace, id, undefined, sessionDir, true);
	const convId = "conv-agy-turbo-1";
	await fs.writeFile(
		path.join(workspace, "agy-fixture.json"),
		JSON.stringify({ stdout: ndjson(initEvent(convId), resultEvent(convId, "turbo answer")) }),
	);

	const child = Bun.spawn(
		[
			process.execPath,
			CLI,
			"launch",
			"--print",
			"--no-tui",
			"--literal-worker",
			"--model",
			"agy/gemini-4-argon-low",
			"--resume",
			id,
			"--",
			"worker",
		],
		{
			cwd: workspace,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env: {
				...process.env,
				PATH: `${binDir}:${process.env.PATH ?? ""}`,
				JEO_CONFIG_DIR: configDir,
				JEO_SESSION_DIR: sessionDir,
				JEO_MESSENGER_FIXED_MODEL: "1",
				JEO_AGY_DANGEROUSLY_SKIP_PERMISSIONS: "1",
				NO_COLOR: "1",
			},
		},
	);
	await child.stdin.write(`${JSON.stringify("turbo prompt")}\n`);
	await child.stdin.end();
	const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
	expect(exitCode).toBe(0);
	expect(stdout.trim()).toBe(`JEO_MESSENGER_RESULT ${JSON.stringify("turbo answer")}`);

	const obs = JSON.parse(await fs.readFile(path.join(workspace, "agy-observed.json"), "utf8")) as { args: string[] };
	expect(obs.args).toContain("--dangerously-skip-permissions");
	expect(obs.args).not.toContain("--sandbox");
}, 30_000);

test("createMessengerCliReply skips usageFallbackModel discovery when discord.model is agy/*", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "jeo-msg-agy-nofb-"));
	dirs.push(root);
	const workspace = path.join(root, "workspace");
	const sessionDir = path.join(root, "sessions");
	await fs.mkdir(workspace, { recursive: true });
	await fs.mkdir(sessionDir, { recursive: true });

	const requestedModels: Array<string | undefined> = [];
	const spawn = ((_cmd: string[], spawnOpts?: { env?: Record<string, string> }) => {
		const nonce = spawnOpts?.env?.JEO_MESSENGER_SHUTDOWN_NONCE;
		const ackLine = nonce ? `JEO_MESSENGER_SHUTDOWN_ACK ${JSON.stringify({ nonce, gone: true })}\n` : "";
		let resolveExit!: (code: number) => void;
		const exited = new Promise<number>(resolve => {
			resolveExit = resolve;
		});
		let pushStdout!: (line: string) => void;
		let closeStdout!: () => void;
		const stdout = new ReadableStream<Uint8Array>({
			start(controller) {
				pushStdout = (line: string) => controller.enqueue(new TextEncoder().encode(line));
				closeStdout = () => controller.close();
			},
		});
		let closeStderr!: () => void;
		const stderr = new ReadableStream<Uint8Array>({
			start(controller) {
				closeStderr = () => {
					if (ackLine) controller.enqueue(new TextEncoder().encode(ackLine));
					controller.close();
				};
			},
		});
		return {
			pid: 99998,
			stdin: {
				async write() {
					pushStdout(`JEO_MESSENGER_RESULT ${JSON.stringify("single discovery ok")}\n`);
				},
				async flush() {},
				async end() {},
			},
			stdout,
			stderr,
			exited,
			kill() {
				closeStdout();
				closeStderr();
				resolveExit(0);
			},
			send() {
				closeStdout();
				closeStderr();
				resolveExit(0);
			},
		};
	}) as unknown as typeof Bun.spawn;

	const reply = createMessengerCliReply(
		{
			cwd: workspace,
			sessionDir,
			toolNames: ["read"],
			platforms: {
				discord: {
					tokenEnv: "JEO_DISCORD_BOT_TOKEN",
					allowedUserIds: ["user-1"],
					model: "agy/gemini-4-neon-high",
					usageFallbackModel: "agy/gemini-4-carbon-low",
				},
			},
		},
		spawn,
		async explicit => {
			requestedModels.push(explicit);
			return String(explicit);
		},
	);
	try {
		const out = await reply(
			{
				platform: "discord",
				accountId: "bot-1",
				channelId: "chan-1",
				senderId: "user-1",
				messageId: "msg-nofb",
				text: "hello",
				direct: true,
				mentioned: false,
			},
			new AbortController().signal,
		);
		expect(out).toBe("single discovery ok");
		expect(requestedModels).toEqual(["agy/gemini-4-neon-high"]);
	} finally {
		await reply.close();
	}
});

test("runAgyTurn idleTimeoutMs survives streaming chunks longer than idle window and aborts silent stalls", async () => {
	const convId = "conv-idle-watchdog";
	const streamingChunks = [
		...ndjson(initEvent(convId)),
		...Array.from({ length: 5 }, (_, idx) =>
			`${JSON.stringify({
				event: "step_update",
				step_update: {
					conversation_id: convId,
					step_index: idx + 1,
					state: "ACTIVE",
					step_type: "agent_response",
					text_delta: `c${idx}`,
				},
			})}\n`),
		...ndjson(resultEvent(convId, "c0c1c2c3c4")),
	];
	const aliveDir = await fs.mkdtemp(path.join(os.tmpdir(), "jeo-agy-idle-alive-"));
	dirs.push(aliveDir);
	await fs.writeFile(
		path.join(aliveDir, "agy-fixture.json"),
		JSON.stringify({ stdout: streamingChunks, delayMs: 90 }),
	);
	const ok = await runAgyTurn({
		model: "agy/gemini-4-argon-low",
		prompt: "stream slowly",
		cwd: aliveDir,
		executable: FIXTURE,
		idleTimeoutMs: 250,
		timeoutMs: 3_000,
	});
	expect(ok.response).toBe("c0c1c2c3c4");

	const hangDir = await fs.mkdtemp(path.join(os.tmpdir(), "jeo-agy-idle-hang-"));
	dirs.push(hangDir);
	await fs.writeFile(
		path.join(hangDir, "agy-fixture.json"),
		JSON.stringify({ readyThenHang: true }),
	);
	const started = performance.now();
	await expect(
		runAgyTurn({
			model: "agy/gemini-4-argon-low",
			prompt: "hang quietly",
			cwd: hangDir,
			executable: FIXTURE,
			idleTimeoutMs: 200,
			timeoutMs: 5_000,
		}),
	).rejects.toThrow(/stalled|no output|timeout/i);
	expect(performance.now() - started).toBeLessThan(1_500);
}, 20_000);

test("selectDiscordModel preserves live discovery error details on failure", async () => {
	await expect(
		selectDiscordModel("agy/gemini-4-neon-high", {
			config: { providers: {}, defaultModel: "agy/gemini-4-neon-high", thinkingLevel: "medium" },
			list: async () => ({
				provider: "agy",
				models: [],
				ok: false,
				source: "cli_session",
				error: "Agy model discovery timed out after 30000ms.",
			}),
		}),
	).rejects.toThrow(/Agy model discovery timed out after 30000ms/);
});

test("runAgyTurn keeps HoL-blocked active tool turns alive via transcript progress and 3x active tool window", async () => {
	const convId = "conv-hol-transcript";
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jeo-agy-hol-"));
	dirs.push(dir);
	const transcriptPath = path.join(dir, "transcript.jsonl");
	await fs.writeFile(transcriptPath, '{"step_index":0}\n');

	const makeActiveTool = (id: string) => ({
		event: "step_update",
		step_update: {
			conversation_id: id,
			step_index: 1,
			state: "ACTIVE",
			step_type: "tool",
			tool_name: "run_command",
		},
	});
	await fs.writeFile(
		path.join(dir, "agy-fixture.json"),
		JSON.stringify({
			stdout: [...ndjson(initEvent(convId), makeActiveTool(convId)), ...ndjson(resultEvent(convId, "hol recovered"))],
			preFinalPauseMs: 550,
		}),
	);

	// Touch transcript every 80ms while stdout is blocked (> 3x 120ms = 360ms).
	const writer = setInterval(() => {
		void fs.appendFile(transcriptPath, `{"tick":${Date.now()}}\n`).catch(() => {});
	}, 80);
	try {
		const res = await runAgyTurn({
			model: "agy/gemini-4-argon-low",
			prompt: "wait for background tool",
			cwd: dir,
			executable: FIXTURE,
			idleTimeoutMs: 120,
			timeoutMs: 4_000,
			transcriptPath,
		});
		expect(res.response).toBe("hol recovered");
	} finally {
		clearInterval(writer);
	}

	// Without transcript updates, an ACTIVE tool still gets 3x idleTimeoutMs (120ms * 3 = 360ms > 220ms).
	const extDir = await fs.mkdtemp(path.join(os.tmpdir(), "jeo-agy-ext-tool-"));
	dirs.push(extDir);
	await fs.writeFile(
		path.join(extDir, "agy-fixture.json"),
		JSON.stringify({
			stdout: [...ndjson(initEvent("conv-ext-tool"), makeActiveTool("conv-ext-tool")), ...ndjson(resultEvent("conv-ext-tool", "extended ok"))],
			preFinalPauseMs: 220,
		}),
	);
	const extRes = await runAgyTurn({
		model: "agy/gemini-4-argon-low",
		prompt: "short active tool pause",
		cwd: extDir,
		executable: FIXTURE,
		idleTimeoutMs: 120,
		timeoutMs: 3_000,
		transcriptPath: path.join(extDir, "nonexistent-transcript.jsonl"),
	});
	expect(extRes.response).toBe("extended ok");
}, 20_000);

test("runAgySessionTurn retries once on transient zero-step upstream error, but never on quota or post-step failures", async () => {
	let attempts = 0;
	const notices: string[] = [];
	const ok = await runAgySessionTurn(
		{
			model: "agy/gemini-4-argon-low",
			prompt: "hello",
			cwd: "/tmp",
			history: [{ role: "system", content: "sys" }],
			onNotice: text => notices.push(text),
		},
		{
			retryDelayMs: 10,
			runAgyTurn: async opts => {
				attempts++;
				if (attempts === 1) {
					throw new AgyCliError("NOT_FOUND (code 404): Requested entity was not found. (exit 3).", "exit", 3, "", 0);
				}
				return {
					model: opts.model,
					conversationId: "conv-retried-1",
					response: "retried ok",
					steps: 1,
				};
			},
		},
	);
	expect(attempts).toBe(2);
	expect(ok.response).toBe("retried ok");
	expect(notices.some(n => n.includes("retrying once"))).toBe(true);

	let quotaAttempts = 0;
	await expect(
		runAgySessionTurn(
			{
				model: "agy/gemini-4-argon-low",
				prompt: "hello",
				cwd: "/tmp",
				history: [{ role: "system", content: "sys" }],
			},
			{
				retryDelayMs: 10,
				runAgyTurn: async () => {
					quotaAttempts++;
					throw new AgyCliError("Individual quota reached. Resets in 5m.", "upstream", 1, "", 0);
				},
			},
		),
	).rejects.toThrow(/quota/i);
	expect(quotaAttempts).toBe(1);

	let postStepAttempts = 0;
	await expect(
		runAgySessionTurn(
			{
				model: "agy/gemini-4-argon-low",
				prompt: "hello",
				cwd: "/tmp",
				history: [{ role: "system", content: "sys" }],
			},
			{
				retryDelayMs: 10,
				runAgyTurn: async () => {
					postStepAttempts++;
					throw new AgyCliError("NOT_FOUND (code 404): Requested entity was not found. (exit 3).", "exit", 3, "", 2);
				},
			},
		),
	).rejects.toThrow(/NOT_FOUND/);
	expect(postStepAttempts).toBe(1);
});

test("literal-worker emits JEO_MESSENGER_LIMIT and keeps worker alive on agy timeout and quota errors", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "jeo-msg-agy-limit-"));
	dirs.push(root);
	const workspace = path.join(root, "workspace");
	const configDir = path.join(root, "config");
	const sessionDir = path.join(root, "sessions");
	const binDir = path.join(root, "bin");
	for (const dir of [workspace, configDir, sessionDir, binDir]) await fs.mkdir(dir, { recursive: true });
	await fs.symlink(FIXTURE, path.join(binDir, "agy"));
	await fs.writeFile(path.join(configDir, "config.json"), JSON.stringify({ providers: {}, defaultModel: "openai/gpt-5" }));

	const id = "32345678-1234-4234-a234-123456789abc";
	await createSession(workspace, id, undefined, sessionDir, true);

	await fs.writeFile(
		path.join(workspace, "agy-fixture.json"),
		JSON.stringify({ readyThenHang: true }),
	);

	const child = Bun.spawn(
		[
			process.execPath,
			CLI,
			"launch",
			"--print",
			"--no-tui",
			"--literal-worker",
			"--model",
			"agy/gemini-4-argon-low",
			"--resume",
			id,
			"--",
			"worker",
		],
		{
			cwd: workspace,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env: {
				...process.env,
				PATH: `${binDir}:${process.env.PATH ?? ""}`,
				JEO_CONFIG_DIR: configDir,
				JEO_SESSION_DIR: sessionDir,
				JEO_MESSENGER_FIXED_MODEL: "1",
				JEO_AGY_IDLE_TIMEOUT_MS: "200",
				NO_COLOR: "1",
			},
		},
	);

	const stderrLines: string[] = [];
	const stderrDone = (async () => {
		const reader = child.stderr.getReader();
		const decoder = new TextDecoder();
		let buf = "";
		while (true) {
			const part = await reader.read();
			if (part.done) break;
			buf += decoder.decode(part.value, { stream: true });
			const lines = buf.split("\n");
			buf = lines.pop() ?? "";
			stderrLines.push(...lines.filter(Boolean));
		}
		if (buf.trim()) stderrLines.push(buf.trim());
	})();

	const reader = child.stdout.getReader();
	const decoder = new TextDecoder();
	let stdoutBuf = "";
	async function nextStdoutLine(): Promise<string> {
		for (;;) {
			const nl = stdoutBuf.indexOf("\n");
			if (nl >= 0) {
				const line = stdoutBuf.slice(0, nl);
				stdoutBuf = stdoutBuf.slice(nl + 1);
				return line;
			}
			const part = await reader.read();
			if (part.done) throw new Error(`unexpected EOF on stdout; buffered=${stdoutBuf}`);
			stdoutBuf += decoder.decode(part.value, { stream: true });
		}
	}

	try {
		await child.stdin.write(`${JSON.stringify("first hangs")}\n`);
		await child.stdin.flush();
		const line1 = await nextStdoutLine();
		expect(line1.startsWith("JEO_MESSENGER_LIMIT ")).toBe(true);
		const msg1 = JSON.parse(line1.slice("JEO_MESSENGER_LIMIT ".length)) as string;
		expect(msg1).toContain("timed out");

		const convId = "conv-after-timeout";
		await fs.writeFile(
			path.join(workspace, "agy-fixture.json"),
			JSON.stringify({ stdout: ndjson(initEvent(convId), resultEvent(convId, "recovered next turn")) }),
		);
		await child.stdin.write(`${JSON.stringify("follow up")}\n`);
		await child.stdin.flush();
		const line2 = await nextStdoutLine();
		expect(line2).toBe(`JEO_MESSENGER_RESULT ${JSON.stringify("recovered next turn")}`);

		await child.stdin.end();
		const exitCode = await child.exited;
		await stderrDone;
		expect(exitCode).toBe(0);
		expect(stderrLines.some(line => line.includes("JEO_MESSENGER_ERROR_DETAIL") && line.includes("stalled"))).toBe(true);
	} finally {
		try { child.kill(); } catch {}
	}
}, 30_000);

test("runMessengerCommand wires onError into createDiscordAdapter", async () => {
	const messengerSrc = await fs.readFile(path.join(import.meta.dir, "../src/commands/messenger.ts"), "utf8");
	expect(messengerSrc).toContain("createDiscordAdapter(config.platforms.discord, process.env, { onError:");
});
