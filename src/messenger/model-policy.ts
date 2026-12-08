import { isRateLimitError, isUsageLimitError } from "../util/retry";

/** True when a turn's stop reason is a persistent provider usage/quota limit. The engine stores the
 *  `friendlyProviderError` rewrite as the stop reason, so that wording is matched as well as the raw one. */
function stoppedOnUsageLimit(reason: string): boolean {
	return isUsageLimitError(reason) || /usage\/quota limit reached/i.test(reason);
}

/** True when the provider blocked the account pending a one-time verification (Google Cloud Code
 *  Assist 403 VALIDATION_REQUIRED). No retry or re-login clears it, so it is handled like a limit:
 *  fall back to another model, otherwise tell the chat user what is blocking the request. */
function stoppedOnAccountVerification(reason: string): boolean {
	return /requires account verification|verify your account|VALIDATION_REQUIRED/i.test(reason);
}

/** Switch a messenger worker to its usage-fallback model when the primary model hits a persistent
 *  usage/quota limit, at ANY step of the turn. The rerun continues from the shared history, so a
 *  step that already ran its tools is never replayed: the provider error is raised by the model
 *  call that would have started the next step. Gating this on `steps === 1` made a limit reached
 *  mid-turn kill the worker and surface the generic "request could not be completed" reply. */
export function messengerUsageFallback(fallback: string | undefined, current: string, result: { done: boolean; steps: number; stopClass?: unknown; doneReason?: string }): string | undefined {
	if (!fallback || fallback === current || result.done || result.stopClass) return undefined;
	const reason = result.doneReason ?? "";
	return stoppedOnUsageLimit(reason) || stoppedOnAccountVerification(reason) ? fallback : undefined;
}

/** The reply a messenger user gets when a turn stopped on a provider rate/usage limit that no fallback
 *  absorbed. Without it the worker reported a bare failure and the user saw only the generic "request
 *  could not be completed" text, with no hint that waiting for the limit to reset is what helps.
 *  Returns undefined for every other kind of stop. The provider's own error text is not forwarded: it
 *  carries CLI-only advice (`/model`, `/route on`) that means nothing in a chat channel. */
export function messengerLimitReply(result: { done: boolean; stopClass?: unknown; completionRejected?: boolean; doneReason?: string }, fallbackConfigured: boolean): string | undefined {
	if (result.done || result.stopClass || result.completionRejected) return undefined;
	const reason = result.doneReason ?? "";
	if (stoppedOnUsageLimit(reason)) {
		const operatorHint = fallbackConfigured ? "" : " The operator can set usageFallbackModel so the messenger service switches models instead of stopping.";
		return `The model's usage limit was reached, so this request stopped before it finished. Try again once the limit resets.${operatorHint}`;
	}
	if (stoppedOnAccountVerification(reason)) {
		const url = /https:\/\/[^\s"'<>)]+/.exec(reason)?.[0];
		const operatorHint = fallbackConfigured ? "" : " The operator can set usageFallbackModel to a model on another provider so the messenger service keeps answering meanwhile.";
		return `The model provider needs the account verified before it will answer, so this request stopped before it finished.${url ? ` Open ${url} to verify the account, then try again.` : " Complete the provider's account verification, then try again."}${operatorHint}`;
	}
	if (!isRateLimitError(new Error(reason))) return undefined;
	const wait = /retry after ([^.]+)\./i.exec(reason)?.[1];
	return `The model provider is rate limiting requests, so this request stopped before it finished. Try again ${wait ? `in ${wait}` : "in a moment"}.`;
}
