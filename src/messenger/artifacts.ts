import * as fsConstants from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ImageAttachment } from "../ai/types";
import {
	fetchTrustedUrl,
	fitDiscordMediaContextToBytes,
	formatDiscordMediaContext,
	validateDiscordAttachmentUrl,
	validateDiscordMediaUrl,
	type DiscordExtractedMedia,
	type DiscordMediaCandidate,
	type DiscordMediaContext,
	type DiscordMediaItemContext,
	type StagedInputFileDescriptor,
} from "../agent/notify/discord-attachments";
import { imageMediaTypeFromBytes } from "../util/file-attachment";
import { messengerConversationKey } from "./gateway";
import type { MessengerMessage } from "./types";

const MAX_ARTIFACT_SIZE = 8 * 1024 * 1024;
const MAX_MEDIA_FILE_BYTES = 25 * 1024 * 1024;
const MAX_MEDIA_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_MEDIA_CONTEXT_BYTES = 16 * 1024;
const CDN_HOSTS: Record<string, true> = { "cdn.discordapp.com": true, "media.discordapp.net": true };
const MAX_ARTIFACTS = 10;
const MAX_MEDIA_DOWNLOAD_ATTEMPTS = 12;
const ARTIFACT_GUIDANCE = (directory: string): string =>
	`To deliver a requested file, write it inside ${directory} and put [artifact:relative/path] on its own line in your final response. Only files in that directory can be uploaded; each must be at most 8 MiB. Never include credentials or secrets in output files.`;

export function messengerArtifactDirectory(root: string, message: MessengerMessage): string {
	const route = new Bun.CryptoHasher("sha256").update(messengerConversationKey(message)).digest("hex");
	return path.join(root, route);
}

export async function prepareMessengerArtifactDirectory(root: string, message: MessengerMessage): Promise<string> {
	const rootStat = await fs.lstat(root);
	if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("Invalid artifact directory");
	const directory = messengerArtifactDirectory(root, message);
	await fs.mkdir(directory, { recursive: true, mode: 0o700 });
	const stat = await fs.lstat(directory);
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Invalid artifact directory");
	return directory;
}

async function withAbort<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) throw new Error("Attachment download aborted");
	const stopped = Promise.withResolvers<never>();
	const abort = (): void => stopped.reject(new Error("Attachment download aborted"));
	signal.addEventListener("abort", abort, { once: true });
	try {
		return await Promise.race([operation(), stopped.promise]);
	} finally {
		signal.removeEventListener("abort", abort);
	}
}

export async function downloadMessengerAttachments(
	directory: string,
	message: MessengerMessage,
	signal: AbortSignal,
	fetchImpl: typeof fetch = fetch,
	timeoutMs = 30_000,
): Promise<string[]> {
	const attachments = message.attachments ?? [];
	if (attachments.length > MAX_ARTIFACTS) throw new Error("Too many attachments");
	const paths: string[] = [];
	for (const [index, attachment] of attachments.entries()) {
		const url = new URL(attachment.url);
		if (
			!Object.hasOwn(CDN_HOSTS, url.hostname) ||
			url.protocol !== "https:" ||
			url.port ||
			url.username ||
			url.password ||
			!url.pathname.startsWith("/attachments/")
		)
			throw new Error("Invalid attachment URL");
		if (!Number.isSafeInteger(attachment.size) || attachment.size < 0 || attachment.size > MAX_ARTIFACT_SIZE)
			throw new Error("Invalid attachment size");
		const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
		const response = await withAbort(
			() => fetchImpl(url, { signal: downloadSignal, redirect: "error" }),
			downloadSignal,
		);
		if (!response.ok || !response.body) throw new Error("Attachment download failed");
		const reader = response.body.getReader();
		const chunks: Uint8Array[] = [];
		let size = 0;
		try {
			while (true) {
				const { done, value } = await withAbort(() => reader.read(), downloadSignal);
				if (done) break;
				size += value.byteLength;
				if (size > MAX_ARTIFACT_SIZE || size > attachment.size) throw new Error("Attachment exceeds declared size");
				chunks.push(value);
			}
		} finally {
			void reader.cancel().catch(() => {});
		}
		if (size !== attachment.size) throw new Error("Attachment size mismatch");
		const safeName =
			path
				.basename(attachment.filename)
				.replace(/[^a-zA-Z0-9._-]/gu, "_")
				.slice(0, 100) || "attachment";
		const id = new Bun.CryptoHasher("sha256").update(message.messageId).digest("hex");
		const file = path.join(directory, `input-${id}-${index}-${safeName}`);
		await fs.writeFile(file, Buffer.concat(chunks), { flag: "wx", mode: 0o600 });
		paths.push(file);
	}
	return paths;
}

export async function messengerArtifactPrompt(
	root: string | undefined,
	message: MessengerMessage,
	signal: AbortSignal,
): Promise<string> {
	if (!root) {
		if (message.attachments?.length) throw new Error("Discord attachments are not enabled");
		return "";
	}
	const directory = await prepareMessengerArtifactDirectory(root, message);
	const inputs = await downloadMessengerAttachments(directory, message, signal);
	const base = ARTIFACT_GUIDANCE(directory);
	return inputs.length ? `${base}\nIncoming files: ${inputs.join(", ")}` : base;
}

export interface PreparedMessengerDiscordInput {
	promptText: string;
	artifactContext: string;
	images?: ImageAttachment[];
}

function synthesizeExtractedMedia(message: MessengerMessage): DiscordExtractedMedia | undefined {
	if (message.media?.hasInboundPayload) return message.media;
	const attachments = message.attachments ?? [];
	if (attachments.length === 0) return undefined;
	const candidates: DiscordMediaCandidate[] = attachments.map((attachment, index) => {
		const valid =
			Boolean(attachment.url) &&
			Boolean(attachment.filename) &&
			Number.isSafeInteger(attachment.size) &&
			attachment.size >= 0;
		return {
			source: "direct",
			kind: "attachment",
			name: attachment.filename || `attachment-${index + 1}`,
			downloadUrl: valid ? attachment.url : undefined,
			urlPolicy: "cdn",
			declaredSize: Number.isSafeInteger(attachment.size) && attachment.size >= 0 ? attachment.size : undefined,
			...(valid ? {} : { initialStatus: "failed" as const, initialReason: "Invalid attachment metadata" }),
		};
	});
	return {
		candidates,
		embeds: [],
		forwardTexts: [],
		hasDirectAttachments: true,
		hasInboundPayload: true,
	};
}

function sanitizeMediaFilename(name: string, index: number, mediaType?: string): string {
	const cleaned = path
		.basename(name)
		.replace(/[^a-zA-Z0-9._-]/gu, "_")
		.slice(0, 100);
	if (cleaned && cleaned !== "." && cleaned !== "..") return cleaned;
	const ext = mediaType?.split("/")[1]?.replace("jpeg", "jpg") || "bin";
	return `media-${index + 1}.${ext}`;
}

async function readBoundedResponse(
	response: Response,
	signal: AbortSignal,
	maxBytes: number,
	declaredSize?: number,
): Promise<Uint8Array> {
	if (!response.body) throw new Error("Media download returned empty body");
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (true) {
			const { done, value } = await withAbort(() => reader.read(), signal);
			if (done) break;
			size += value.byteLength;
			if (size > maxBytes) throw new Error("Media exceeds size limit");
			if (declaredSize !== undefined && size > declaredSize) {
				throw new Error("Attachment exceeds declared size");
			}
			chunks.push(value);
		}
	} finally {
		void reader.cancel().catch(() => {});
	}
	if (declaredSize !== undefined && size !== declaredSize) {
		throw new Error("Attachment size mismatch");
	}
	return Buffer.concat(chunks);
}

/**
 * Prepare a Discord messenger turn: downloads trusted inbound media (attachments,
 * embeds, stickers, replies, forwards), verifies image magic bytes into multimodal
 * ImageAttachments, and stages files to artifactDir when configured.
 * Without artifactDir, verified images are still delivered in memory (zero disk writes)
 * while non-image attachments are skipped/rejected without touching the filesystem.
 */
export async function prepareMessengerDiscordInput(
	root: string | undefined,
	message: MessengerMessage,
	signal: AbortSignal,
	fetchImpl: typeof fetch = fetch,
	timeoutMs = 30_000,
): Promise<PreparedMessengerDiscordInput> {
	const extracted = synthesizeExtractedMedia(message);
	if (!extracted) {
		if (!root) return { promptText: message.text, artifactContext: "" };
		const directory = await prepareMessengerArtifactDirectory(root, message);
		return { promptText: message.text, artifactContext: ARTIFACT_GUIDANCE(directory) };
	}

	const directory = root ? await prepareMessengerArtifactDirectory(root, message) : undefined;
	const messageHash = new Bun.CryptoHasher("sha256").update(message.messageId).digest("hex");
	const images: ImageAttachment[] = [];
	const inputs: string[] = [];
	const mediaItems: DiscordMediaItemContext[] = [];
	const stagedDescriptors: StagedInputFileDescriptor[] = [];
	let totalBytes = 0;
	let deliveredCount = 0;
	let downloadAttempts = 0;

	for (const [index, candidate] of extracted.candidates.entries()) {
		if (signal.aborted) throw new Error("Attachment download aborted");
		const baseMeta = {
			source: candidate.source,
			kind: candidate.kind,
			name: candidate.name || `media-${index + 1}`,
			...(candidate.contentType ? { contentType: candidate.contentType } : {}),
			...(candidate.width !== undefined ? { width: candidate.width } : {}),
			...(candidate.height !== undefined ? { height: candidate.height } : {}),
			...(candidate.description ? { description: candidate.description } : {}),
			...(candidate.externalUrl ? { externalUrl: candidate.externalUrl } : {}),
		};
		if (candidate.initialStatus) {
			mediaItems.push({
				...baseMeta,
				status: candidate.initialStatus,
				...(candidate.initialReason ? { reason: candidate.initialReason } : {}),
			});
			continue;
		}
		if (!candidate.downloadUrl) {
			mediaItems.push({
				...baseMeta,
				status: "metadata_only",
			});
			continue;
		}
		if (deliveredCount >= MAX_ARTIFACTS || downloadAttempts >= MAX_MEDIA_DOWNLOAD_ATTEMPTS) {
			mediaItems.push({
				...baseMeta,
				status: "skipped",
				reason: `Media limit reached (${MAX_ARTIFACTS})`,
			});
			continue;
		}
		if (
			candidate.declaredSize !== undefined &&
			(!Number.isSafeInteger(candidate.declaredSize) ||
				candidate.declaredSize < 0 ||
				candidate.declaredSize > MAX_MEDIA_FILE_BYTES)
		) {
			mediaItems.push({
				...baseMeta,
				status: "failed",
				reason: "Invalid or oversized media",
			});
			continue;
		}
		const remainingBudget = MAX_MEDIA_TOTAL_BYTES - totalBytes;
		if (remainingBudget <= 0 || (candidate.declaredSize !== undefined && candidate.declaredSize > remainingBudget)) {
			mediaItems.push({
				...baseMeta,
				status: "skipped",
				reason: "Total media size budget exceeded",
			});
			continue;
		}

		downloadAttempts++;
		const validate = candidate.urlPolicy === "cdn" ? validateDiscordAttachmentUrl : validateDiscordMediaUrl;
		const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
		let bytes: Uint8Array;
		try {
			const response = await withAbort(
				() => fetchTrustedUrl(candidate.downloadUrl!, fetchImpl, downloadSignal, validate),
				downloadSignal,
			);
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const limit = Math.min(MAX_MEDIA_FILE_BYTES, remainingBudget);
			bytes = await readBoundedResponse(response, downloadSignal, limit, candidate.declaredSize);
		} catch (error) {
			if (signal.aborted) throw new Error("Attachment download aborted");
			mediaItems.push({
				...baseMeta,
				status: "failed",
				reason: error instanceof Error ? error.message : String(error),
			});
			continue;
		}

		const mediaType = imageMediaTypeFromBytes(bytes);
		const safeName = sanitizeMediaFilename(candidate.name || `media-${index + 1}`, index, mediaType ?? undefined);

		if (directory) {
			totalBytes += bytes.byteLength;
			deliveredCount++;
			const file = path.join(directory, `input-${messageHash}-${index}-${safeName}`);
			await fs.writeFile(file, bytes, { flag: "wx", mode: 0o600 });
			inputs.push(file);
			const stagedName = path.basename(file);
			if (mediaType && images.length < MAX_ARTIFACTS) {
				images.push({ mediaType, data: Buffer.from(bytes).toString("base64") });
				stagedDescriptors.push({
					stagedName,
					byteSize: bytes.byteLength,
					mediaType,
					imageIndex: images.length,
				});
			} else {
				stagedDescriptors.push({
					stagedName,
					byteSize: bytes.byteLength,
				});
			}
			mediaItems.push({
				...baseMeta,
				stagedName,
				...(mediaType ? { contentType: mediaType } : {}),
				size: bytes.byteLength,
				status: "staged",
			});
			continue;
		}

		if (mediaType && images.length < MAX_ARTIFACTS) {
			totalBytes += bytes.byteLength;
			deliveredCount++;
			images.push({ mediaType, data: Buffer.from(bytes).toString("base64") });
			stagedDescriptors.push({
				stagedName: safeName,
				byteSize: bytes.byteLength,
				mediaType,
				imageIndex: images.length,
			});
			mediaItems.push({
				...baseMeta,
				stagedName: safeName,
				contentType: mediaType,
				size: bytes.byteLength,
				status: "staged",
			});
		} else {
			mediaItems.push({
				...baseMeta,
				size: bytes.byteLength,
				status: "skipped",
				reason: mediaType
					? `Image limit reached (${MAX_ARTIFACTS})`
					: "Non-image attachment requires discord.artifactDir",
			});
		}
	}

	const hasText = Boolean(message.text.trim());
	const hasContextualText = Boolean(
		extracted.embeds.length || extracted.replyText || extracted.forwardTexts.length,
	);
	if (!hasText && images.length === 0 && inputs.length === 0 && !hasContextualText) {
		const failed = mediaItems.find(item => item.status === "failed");
		if (failed) throw new Error(failed.reason || "Discord media download failed");
		const needsDir = mediaItems.find(item => item.reason?.includes("artifactDir"));
		if (needsDir) throw new Error("Non-image Discord attachments require discord.artifactDir");
		if (mediaItems.every(item => item.status !== "metadata_only")) {
			throw new Error("Discord media could not be delivered");
		}
	}

	const context: DiscordMediaContext | undefined = fitDiscordMediaContextToBytes(
		{
			items: mediaItems,
			embeds: extracted.embeds,
			...(extracted.replyText ? { replyText: extracted.replyText } : {}),
			...(extracted.forwardTexts.length ? { forwardTexts: extracted.forwardTexts } : {}),
		},
		MAX_MEDIA_CONTEXT_BYTES,
	);
	const mediaBlock = formatDiscordMediaContext(context, stagedDescriptors);
	const parts: string[] = [];
	if (directory) parts.push(ARTIFACT_GUIDANCE(directory));
	if (inputs.length) parts.push(`Incoming files: ${inputs.join(", ")}`);
	if (mediaBlock) parts.push(mediaBlock);

	return {
		promptText: hasText ? message.text : "Please inspect the attached Discord media.",
		artifactContext: parts.join("\n"),
		...(images.length ? { images } : {}),
	};
}

export async function readMessengerArtifacts(
	root: string,
	message: MessengerMessage,
	text: string,
): Promise<{
	text: string;
	files: { name: string; data: Uint8Array }[];
}> {
	const names: string[] = [];
	const cleaned = text
		.replace(/^\s*\[artifact:([^\]\r\n]+)\]\s*$/gmu, (_match, name: string) => {
			names.push(name);
			return "";
		})
		.trim();
	if (names.length > MAX_ARTIFACTS) throw new Error("Too many output files");
	if (!names.length) return { text, files: [] };
	const directory = await prepareMessengerArtifactDirectory(root, message);
	const files: { name: string; data: Uint8Array }[] = [];
	for (const name of names) {
		if (
			!name ||
			path.isAbsolute(name) ||
			name.includes("\\") ||
			name.split("/").some(part => !part || part === "." || part === "..")
		) {
			throw new Error("Invalid output file path");
		}
		let current = path.resolve(directory);
		for (const part of name.split("/")) {
			current = path.join(current, part);
			const entry = await fs.lstat(current);
			if (entry.isSymbolicLink()) throw new Error("Output file symlinks are not allowed");
		}
		if (!(await fs.lstat(current)).isFile()) throw new Error("Output file is not a regular file");
		const handle = await fs.open(
			current,
			fsConstants.constants.O_RDONLY | fsConstants.constants.O_NOFOLLOW | fsConstants.constants.O_NONBLOCK,
		);
		try {
			const stat = await handle.stat();
			if (!stat.isFile() || stat.size > MAX_ARTIFACT_SIZE)
				throw new Error("Output file is invalid or exceeds 8 MiB");
			const data = Buffer.alloc(stat.size + 1);
			let offset = 0;
			while (offset < data.length) {
				const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
				if (!bytesRead) break;
				offset += bytesRead;
			}
			if (offset !== stat.size) throw new Error("Output file changed while being read");
			files.push({ name: path.basename(name), data: data.subarray(0, offset) });
		} finally {
			await handle.close();
		}
	}
	return { text: cleaned, files };
}
