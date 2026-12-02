import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseLiteralWorkerFrame } from "../src/commands/launch";
import { prepareMessengerDiscordInput } from "../src/messenger/artifacts";
import { createDiscordAdapter } from "../src/messenger/discord";
import { isMessengerMessageAllowed } from "../src/messenger/gateway";
import { createLiveDiscordBridge } from "../src/messenger/live-session";
import { createMessengerSessionPool } from "../src/messenger/session-pool";
import type { MessengerConfig, MessengerMessage } from "../src/messenger/types";

const PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
	"base64",
);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
	}
});

function baseConfig(overrides: Partial<NonNullable<MessengerConfig["platforms"]["discord"]>> = {}): MessengerConfig {
	return {
		version: 1,
		workspace: "/tmp/jeo-test-workspace",
		model: "openai/gpt-5.4",
		timeoutMs: 30_000,
		sandbox: { enabled: false },
		platforms: {
			discord: {
				enabled: true,
				tokenEnv: "TEST_DISCORD_TOKEN",
				allowedChannelIds: ["chan-1"],
				allowedUserIds: ["user-1"],
				allowDirectMessages: true,
				...overrides,
			},
		},
	};
}

function baseMessage(overrides: Partial<MessengerMessage> = {}): MessengerMessage {
	return {
		platform: "discord",
		accountId: "bot-1",
		channelId: "chan-1",
		senderId: "user-1",
		messageId: "msg-100",
		text: "What is in this image?",
		direct: false,
		mentioned: true,
		...overrides,
	};
}

describe("messenger Discord media & image delivery", () => {
	test("delivers verified PNG image in memory without artifactDir (zero disk writes)", async () => {
		const url = "https://cdn.discordapp.com/attachments/1/2/photo.png";
		const fetcher = (async (input: string | URL | Request) => {
			expect(String(input)).toBe(url);
			return new Response(PNG_1X1, { status: 200, headers: { "content-type": "image/png" } });
		}) as typeof fetch;

		const prepared = await prepareMessengerDiscordInput(
			undefined,
			baseMessage({
				text: "Read the code",
				attachments: [{ url, filename: "photo.png", size: PNG_1X1.byteLength }],
			}),
			new AbortController().signal,
			fetcher,
		);

		expect(prepared.promptText).toBe("Read the code");
		expect(prepared.images).toHaveLength(1);
		expect(prepared.images?.[0]).toEqual({
			mediaType: "image/png",
			data: PNG_1X1.toString("base64"),
		});
		expect(prepared.artifactContext).toContain("[Discord media context");
		expect(prepared.artifactContext).toContain("[inline #image01]");
		expect(prepared.artifactContext).not.toContain("Incoming files:");
	});

	test("accepts image-only Discord messages without artifactDir and provides default prompt text", async () => {
		const url = "https://cdn.discordapp.com/attachments/1/2/screen.png";
		const msg = baseMessage({
			text: "",
			attachments: [{ url, filename: "screen.png", size: PNG_1X1.byteLength }],
		});
		expect(isMessengerMessageAllowed(msg, baseConfig())).toBe(true);

		const fetcher = (async () => new Response(PNG_1X1, { status: 200 })) as typeof fetch;
		const prepared = await prepareMessengerDiscordInput(
			undefined,
			msg,
			new AbortController().signal,
			fetcher,
		);
		expect(prepared.promptText).toBe("Please inspect the attached Discord media.");
		expect(prepared.images).toHaveLength(1);
		expect(prepared.images?.[0]?.mediaType).toBe("image/png");
	});

	test("with artifactDir stages both image and text files to disk and attaches only verified images", async () => {
		const root = await makeTempDir("jeo-msg-media-");
		const imgUrl = "https://cdn.discordapp.com/attachments/1/2/shot.jpg";
		const txtUrl = "https://cdn.discordapp.com/attachments/1/2/notes.txt";
		const txtBytes = Buffer.from("hello notes", "utf8");
		const fetcher = (async (input: string | URL | Request) => {
			if (String(input) === imgUrl) return new Response(JPEG_MAGIC, { status: 200 });
			if (String(input) === txtUrl) return new Response(txtBytes, { status: 200 });
			return new Response("not found", { status: 404 });
		}) as typeof fetch;

		const prepared = await prepareMessengerDiscordInput(
			root,
			baseMessage({
				attachments: [
					{ url: imgUrl, filename: "shot.jpg", size: JPEG_MAGIC.byteLength },
					{ url: txtUrl, filename: "notes.txt", size: txtBytes.byteLength },
				],
			}),
			new AbortController().signal,
			fetcher,
		);

		expect(prepared.images).toHaveLength(1);
		expect(prepared.images?.[0]?.mediaType).toBe("image/jpeg");
		expect(prepared.artifactContext).toContain("Incoming files:");
		expect(prepared.artifactContext).toContain("shot.jpg");
		expect(prepared.artifactContext).toContain("notes.txt");
		expect(prepared.artifactContext).toContain("[inline #image01]");
	});

	test("rejects spoofed .png non-image alone without artifactDir and skips non-image when paired with text", async () => {
		const fakeBytes = Buffer.from("not really a png file", "utf8");
		const url = "https://cdn.discordapp.com/attachments/1/2/fake.png";
		const fetcher = (async () => new Response(fakeBytes, { status: 200 })) as typeof fetch;

		await expect(
			prepareMessengerDiscordInput(
				undefined,
				baseMessage({
					text: "",
					attachments: [{ url, filename: "fake.png", size: fakeBytes.byteLength }],
				}),
				new AbortController().signal,
				fetcher,
			),
		).rejects.toThrow("Non-image Discord attachments require discord.artifactDir");

		const withText = await prepareMessengerDiscordInput(
			undefined,
			baseMessage({
				text: "Check this file",
				attachments: [{ url, filename: "fake.png", size: fakeBytes.byteLength }],
			}),
			new AbortController().signal,
			fetcher,
		);
		expect(withText.images).toBeUndefined();
		expect(withText.artifactContext).toContain("Non-image attachment requires discord.artifactDir");
	});

	test("blocks untrusted attachment hosts and untrusted redirects", async () => {
		const evilUrl = "https://evil.example/payload.png";
		let called = false;
		const fetcher = (async () => {
			called = true;
			return new Response(PNG_1X1, { status: 200 });
		}) as typeof fetch;

		await expect(
			prepareMessengerDiscordInput(
				undefined,
				baseMessage({
					text: "",
					attachments: [{ url: evilUrl, filename: "payload.png", size: PNG_1X1.byteLength }],
				}),
				new AbortController().signal,
				fetcher,
			),
		).rejects.toThrow();
		expect(called).toBe(false);

		const redirectUrl = "https://cdn.discordapp.com/attachments/1/2/redir.png";
		const redirectFetcher = (async () =>
			new Response(null, { status: 302, headers: { location: "https://evil.example/steal.png" } })) as typeof fetch;
		await expect(
			prepareMessengerDiscordInput(
				undefined,
				baseMessage({
					text: "",
					attachments: [{ url: redirectUrl, filename: "redir.png", size: PNG_1X1.byteLength }],
				}),
				new AbortController().signal,
				redirectFetcher,
			),
		).rejects.toThrow();
	});

	test("createDiscordAdapter extracts multi-source media (embed image + forwarded snapshot) on media-only events", async () => {
		let captured: MessengerMessage | undefined;
		const delivered = Promise.withResolvers<void>();
		class FakeSocket extends EventTarget {
			readyState = 1;
			sent: string[] = [];
			constructor() {
				super();
				queueMicrotask(() => {
					this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }) }));
				});
			}
			send(data: string): void {
				this.sent.push(data);
				const parsed = JSON.parse(data) as { op?: number };
				if (parsed.op === 2) {
					queueMicrotask(() => {
						this.dispatchEvent(
							new MessageEvent("message", {
								data: JSON.stringify({
									op: 0,
									t: "READY",
									s: 1,
									d: { v: 10, user: { id: "bot-1" }, session_id: "gw-1", resume_gateway_url: "wss://gateway.discord.gg" },
								}),
							}),
						);
						this.dispatchEvent(
							new MessageEvent("message", {
								data: JSON.stringify({
									op: 0,
									t: "MESSAGE_CREATE",
									s: 2,
									d: {
										id: "msg-embed-1",
										channel_id: "chan-1",
										author: { id: "user-1", bot: false },
										content: "<@bot-1>",
										mentions: [{ id: "bot-1" }],
										attachments: [],
										embeds: [
											{
												title: "Snapshot",
												image: {
													url: "https://images-ext-1.discordapp.net/external/abc/https/example.com/pic.png",
													proxy_url: "https://images-ext-1.discordapp.net/external/abc/https/example.com/pic.png",
												},
											},
										],
										message_snapshots: [
											{
												message: {
													content: "Forwarded note",
													attachments: [
														{
															url: "https://cdn.discordapp.com/attachments/1/2/fwd.png",
															filename: "fwd.png",
															size: PNG_1X1.byteLength,
														},
													],
												},
											},
										],
									},
								}),
							}),
						);
						delivered.resolve();
					});
				}
			}
			close(): void {
				this.readyState = 3;
				this.dispatchEvent(new CloseEvent("close", { code: 1000 }));
			}
		}

		const fetchMock = (async (input: string | URL | Request) => {
			const url = String(input);
			if (url.endsWith("/users/@me")) {
				return new Response(JSON.stringify({ id: "bot-1", bot: true }), { status: 200 });
			}
			if (url.endsWith("/gateway/bot")) {
				return new Response(JSON.stringify({ url: "wss://gateway.discord.gg" }), { status: 200 });
			}
			return new Response(PNG_1X1, { status: 200 });
		}) as typeof fetch;

		const adapter = createDiscordAdapter(
			{
				enabled: true,
				tokenEnv: "TEST_DISCORD_TOKEN",
				allowedChannelIds: ["chan-1"],
				allowedUserIds: ["user-1"],
			},
			{ TEST_DISCORD_TOKEN: "tok" },
			{ fetch: fetchMock, WebSocket: FakeSocket as unknown as typeof WebSocket },
		);
		const stopController = new AbortController();
		const running = adapter.start(async message => {
			captured = message;
		}, stopController.signal);
		await delivered.promise;
		await Bun.sleep(20);
		stopController.abort();
		await running.catch(() => {});

		expect(captured).toBeDefined();
		expect(captured?.media?.hasInboundPayload).toBe(true);
		expect(isMessengerMessageAllowed(captured!, baseConfig())).toBe(true);

		const prepared = await prepareMessengerDiscordInput(
			undefined,
			captured!,
			new AbortController().signal,
			fetchMock,
		);
		expect(prepared.images).toHaveLength(2);
		expect(prepared.artifactContext).toContain("Forwarded note");
	});

	test("parseLiteralWorkerFrame accepts plain strings and validated {text, images} frames and rejects bad payloads", () => {
		expect(parseLiteralWorkerFrame(JSON.stringify("hello"))).toEqual({ text: "hello" });

		const b64 = PNG_1X1.toString("base64");
		expect(
			parseLiteralWorkerFrame(JSON.stringify({ text: "look", images: [{ mediaType: "image/png", data: b64 }] })),
		).toEqual({
			text: "look",
			images: [{ mediaType: "image/png", data: b64 }],
		});

		expect(() => parseLiteralWorkerFrame(JSON.stringify("   "))).toThrow();
		expect(() =>
			parseLiteralWorkerFrame(JSON.stringify({ text: "bad", images: [{ mediaType: "application/pdf", data: b64 }] })),
		).toThrow("Invalid messenger image");
		expect(() =>
			parseLiteralWorkerFrame(
				JSON.stringify({
					text: "too many",
					images: Array.from({ length: 11 }, () => ({ mediaType: "image/png", data: b64 })),
				}),
			),
		).toThrow("Invalid messenger image list");
	});

	test("MessengerSessionPool sends plain string without images and structured frame with images", async () => {
		const receivedFrames: string[] = [];
		const pool = createMessengerSessionPool(
			() => {
				const exit = Promise.withResolvers<number>();
				let out!: ReadableStreamDefaultController<Uint8Array>;
				let err!: ReadableStreamDefaultController<Uint8Array>;
				const stdout = new ReadableStream<Uint8Array>({ start(c) { out = c; } });
				const stderr = new ReadableStream<Uint8Array>({ start(c) { err = c; } });
				const encoder = new TextEncoder();
				const proc = {
					stdin: {
						write(chunk: string | Uint8Array) {
							const text = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
							for (const line of text.split("\n")) {
								if (!line.trim()) continue;
								receivedFrames.push(line);
								const parsed = parseLiteralWorkerFrame(line);
								const reply = `images=${parsed.images?.length ?? 0} text=${parsed.text}`;
								out.enqueue(encoder.encode(`JEO_MESSENGER_RESULT ${JSON.stringify(reply)}\n`));
							}
							return text.length;
						},
						flush() {},
						end() {},
					},
					stdout,
					stderr,
					exited: exit.promise,
					kill() {
						try { out.close(); } catch {}
						try { err.close(); } catch {}
						exit.resolve(0);
					},
				};
				return proc as unknown as ReturnType<typeof Bun.spawn>;
			},
		);

		try {
			const r1 = await pool.turn("conv-1", ["jeo"], "/tmp", {}, "plain hello", new AbortController().signal);
			expect(r1).toBe("images=0 text=plain hello");
			expect(JSON.parse(receivedFrames[0]!)).toBe("plain hello");

			const r2 = await pool.turn(
				"conv-1",
				["jeo"],
				"/tmp",
				{},
				{ text: "see png", images: [{ mediaType: "image/png", data: PNG_1X1.toString("base64") }] },
				new AbortController().signal,
			);
			expect(r2).toBe("images=1 text=see png");
			expect(JSON.parse(receivedFrames[1]!)).toEqual({
				text: "see png",
				images: [{ mediaType: "image/png", data: PNG_1X1.toString("base64") }],
			});
		} finally {
			await pool.close();
		}
	});

	test("createLiveDiscordBridge forwards verified Discord image attachments to host.runTurn", async () => {
		const url = "https://cdn.discordapp.com/attachments/1/2/live.png";
		let receivedImages: { mediaType: string; data: string }[] | undefined;
		let receivedPrompt = "";
		let triggerMessage: ((msg: MessengerMessage) => Promise<void>) | undefined;

		const fetchMock = (async (input: string | URL | Request) => {
			if (String(input) === url) return new Response(PNG_1X1, { status: 200 });
			return new Response("not found", { status: 404 });
		}) as typeof fetch;

		const sentReplies: string[] = [];
		const bridge = createLiveDiscordBridge(
			{
				sessionId: "sess-1",
				cwd: "/tmp",
				isAlive: () => true,
				isBusy: () => false,
				runTurn: async (promptText, _signal, _trustedContext, images) => {
					receivedPrompt = promptText;
					receivedImages = images;
					return { ok: true, text: `saw ${images?.length ?? 0} image` };
				},
			},
			baseConfig(),
			{
				env: { TEST_DISCORD_TOKEN: "tok" },
				transport: { fetch: fetchMock },
				createAdapter: () => ({
					platform: "discord",
					start: async (onMessage, signal) => {
						triggerMessage = onMessage;
						await new Promise<void>(resolve => {
							if (signal.aborted) resolve();
							else signal.addEventListener("abort", () => resolve(), { once: true });
						});
					},
					send: async (_message, text) => {
						sentReplies.push(typeof text === "string" ? text : String((text as { text?: string })?.text ?? ""));
					},
				}),
			},
			{ acknowledgeFullControl: true },
		);

		try {
			const running = bridge.run();
			await Bun.sleep(10);
			await triggerMessage!(
				baseMessage({
					text: "describe live image",
					attachments: [{ url, filename: "live.png", size: PNG_1X1.byteLength }],
				}),
			);
			await Bun.sleep(20);
			await bridge.close();
			await running.catch(() => {});
			expect(receivedPrompt).toContain("describe live image");
			expect(receivedImages).toHaveLength(1);
			expect(receivedImages?.[0]).toEqual({
				mediaType: "image/png",
				data: PNG_1X1.toString("base64"),
			});
			expect(sentReplies.some(text => text.includes("saw 1 image"))).toBe(true);
		} finally {
			await bridge.close();
		}
	});
});
