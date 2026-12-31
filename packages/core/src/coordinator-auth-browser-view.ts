import { COORDINATOR_AUTH_STYLE as STYLE } from "./coordinator-auth-browser-style.js";
import { isCoordinatorAccountIssuer } from "./coordinator-auth-contract.js";
import { isAuthControllerId } from "./coordinator-auth-controller.js";
import { parseCoordinatorAuthLoopback } from "./coordinator-auth-loopback.js";
import { decodeCoordinatorAuthProof32 } from "./coordinator-auth-proof.js";
import { isBrowserCsrfToken } from "./coordinator-browser-csrf.js";

export const AUTH_BROWSER_FORM_ACTIONS = Object.freeze({
	signIn: "/auth/sign-in",
	startLink: "/auth/link/start",
	confirmLink: "/auth/link/confirm",
	cancelLink: "/auth/link/cancel",
	completeLink: "/auth/link/complete",
	signOut: "/auth/logout",
});

// A conservative client policy, not a provider guarantee about picture hosts.
export const AUTH_BROWSER_AVATAR_HOSTS = Object.freeze({
	"https://accounts.google.com": Object.freeze(["lh3.googleusercontent.com"]),
});

export interface CoordinatorAccountProfileView {
	title: string;
	email?: string;
	emailNote?: string;
	pictureUrl?: string;
	initials: string;
}

export interface CoordinatorAuthBrowserEntity {
	id: string;
	label?: string;
}

export interface CoordinatorAuthLinkConfirmPageInput {
	profile?: unknown;
	issuer: string;
	identity: CoordinatorAuthBrowserEntity;
	device: CoordinatorAuthBrowserEntity;
	group?: CoordinatorAuthBrowserEntity;
	attemptId: string;
	csrfToken: string;
}

export interface CoordinatorAuthCurrentAccountPageInput {
	profile?: unknown;
	issuer: string;
	identity: CoordinatorAuthBrowserEntity;
	csrfToken: string;
}

export interface CoordinatorAuthSigninPageInput {
	csrfToken: string;
}

export interface CoordinatorAuthLinkStartPageInput {
	attemptId: string;
	startCode: string;
	csrfToken: string;
}

export interface CoordinatorAuthSigninContinuePageInput {
	authorizationUrl: string;
}

export type CoordinatorAuthLinkCompletionPageInput =
	| { attemptId: string; state: "waiting" }
	| { attemptId: string; state: "ready"; csrfToken: string };

export interface CoordinatorAuthLinkCompletionHopPageInput {
	destination: string;
	attemptId: string;
	completionSecret: string;
}

export interface CoordinatorAuthBrowserPage {
	body: string;
	headers: Record<string, string>;
}

const GOOGLE_ISSUER = "https://accounts.google.com";
const INVALID_INPUT = "auth_browser_view_invalid_input";
const CONTROLS = /[\p{Cc}\p{Cf}\p{Cs}]/u;
const SENSITIVE_AUTHORIZATION_KEYS = new Set([
	"code",
	"code_verifier",
	"client_secret",
	"access_token",
	"refresh_token",
	"id_token",
]);
const START_SUBMIT_SCRIPT = "document.querySelector('form').requestSubmit();";

function invalidInput(): never {
	throw new Error(INVALID_INPUT);
}

function record(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return undefined;
	return value as Record<string, unknown>;
}

function ownData(
	value: Record<string, unknown>,
	key: string,
	options: { rejectAccessor?: boolean } = {},
): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	if (!descriptor) return undefined;
	if (!Object.hasOwn(descriptor, "value")) {
		if (options.rejectAccessor) invalidInput();
		return undefined;
	}
	return descriptor.value;
}

function displayText(value: unknown, limit: number): string | undefined {
	if (typeof value !== "string" || value.length > limit || CONTROLS.test(value)) return undefined;
	if (!value || value !== value.trim()) return undefined;
	return value;
}

function capturePageField(input: unknown, key: string): unknown {
	try {
		const data = record(input);
		if (!data) return invalidInput();
		return ownData(data, key, { rejectAccessor: true });
	} catch {
		return invalidInput();
	}
}

function captureSigninCsrf(input: unknown): string {
	const csrfToken = capturePageField(input, "csrfToken");
	// Shape validation only; the controller verifies the token before starting sign-in.
	if (!isBrowserCsrfToken(csrfToken)) return invalidInput();
	return csrfToken;
}

function captureAuthorizationUrl(input: unknown): string {
	try {
		const text = displayText(capturePageField(input, "authorizationUrl"), 8192);
		if (!text || text.includes("\\") || text.includes("#")) return invalidInput();
		const url = new URL(text);
		if (
			url.href !== text ||
			url.protocol !== "https:" ||
			url.origin !== GOOGLE_ISSUER ||
			url.username ||
			url.password ||
			url.port ||
			url.hash
		)
			return invalidInput();
		for (const name of url.searchParams.keys()) {
			if (SENSITIVE_AUTHORIZATION_KEYS.has(name.toLowerCase())) return invalidInput();
		}
		return text;
	} catch {
		return invalidInput();
	}
}

function pictureUrl(value: unknown, issuer: string): string | undefined {
	const text = displayText(value, 2048);
	if (!text || issuer !== GOOGLE_ISSUER || text.includes("\\") || text.includes("#")) return;
	try {
		const url = new URL(text);
		if (
			url.protocol !== "https:" ||
			url.username ||
			url.password ||
			url.port ||
			!AUTH_BROWSER_AVATAR_HOSTS[GOOGLE_ISSUER].includes(url.hostname)
		)
			return;
		return url.href;
	} catch {
		return undefined;
	}
}

function initialsFor(name: string | undefined): string {
	if (!name) return "";
	const words = name.split(/\s+/u);
	const chosen = words.length > 1 ? [words[0], words[words.length - 1]] : [words[0]];
	const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
	const initials: string[] = [];
	for (const word of chosen) {
		if (!word) continue;
		const grapheme = segmenter.segment(word)[Symbol.iterator]().next().value?.segment;
		if (!grapheme || !/^[\p{L}\p{N}]/u.test(grapheme) || [...grapheme].length > 4) continue;
		const upper = grapheme.toUpperCase();
		const segments = [...segmenter.segment(upper)];
		if (segments.length !== 1 || [...upper].length > 4 || CONTROLS.test(upper)) continue;
		initials.push(upper);
	}
	return initials.join("");
}

/** Presentation metadata only; names and email never confer account authority. */
export function projectAccountProfileView(
	profile: unknown,
	issuer: string,
): CoordinatorAccountProfileView {
	const fallback = issuer === GOOGLE_ISSUER ? "Google account" : "Linked account";
	try {
		const data = record(profile);
		if (!data) return { title: fallback, initials: "" };
		const name = displayText(ownData(data, "displayName"), 256);
		const email = displayText(ownData(data, "email"), 320);
		const view: CoordinatorAccountProfileView = {
			title: name ?? email ?? fallback,
			initials: initialsFor(name),
		};
		if (email) {
			view.email = email;
			if (ownData(data, "emailVerified") !== true)
				view.emailNote = "Email not verified by provider";
		}
		const picture = pictureUrl(ownData(data, "pictureUrl"), issuer);
		if (picture) view.pictureUrl = picture;
		return view;
	} catch {
		return { title: fallback, initials: "" };
	}
}

export function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function entity(value: unknown, fallback: string): CoordinatorAuthBrowserEntity {
	const data = record(value);
	if (!data) return invalidInput();
	const id = ownData(data, "id", { rejectAccessor: true });
	if (!isAuthControllerId(id)) return invalidInput();
	return {
		id,
		label: displayText(ownData(data, "label", { rejectAccessor: true }), 256) ?? fallback,
	};
}

function capture(input: unknown): {
	data: Record<string, unknown>;
	issuer: string;
	identity: CoordinatorAuthBrowserEntity;
	csrfToken: string;
	profile: CoordinatorAccountProfileView;
} {
	try {
		const data = record(input);
		if (!data) return invalidInput();
		const issuer = ownData(data, "issuer", { rejectAccessor: true });
		const csrfToken = ownData(data, "csrfToken", { rejectAccessor: true });
		if (!isCoordinatorAccountIssuer(issuer) || !isBrowserCsrfToken(csrfToken))
			return invalidInput();
		return {
			data,
			issuer,
			csrfToken,
			identity: entity(ownData(data, "identity", { rejectAccessor: true }), "Identity"),
			profile: projectAccountProfileView(
				ownData(data, "profile", { rejectAccessor: true }),
				issuer,
			),
		};
	} catch {
		return invalidInput();
	}
}

export function profileMarkup(profile: CoordinatorAccountProfileView): string {
	let image = "";
	if (profile.pictureUrl)
		image = `<img src="${escapeHtml(profile.pictureUrl)}" alt="" referrerpolicy="no-referrer" loading="lazy" decoding="async">`;
	let details = "";
	if (profile.email) details += `<p>${escapeHtml(profile.email)}</p>`;
	if (profile.emailNote) details += `<p class="note">${escapeHtml(profile.emailNote)}</p>`;
	return `<section class="profile" aria-label="Account profile"><span class="avatar"><span class="initials" aria-hidden="true">${escapeHtml(profile.initials)}</span>${image}</span><div class="profile-text"><h2>${escapeHtml(profile.title)}</h2>${details}</div></section>`;
}

export function entityMarkup(value: CoordinatorAuthBrowserEntity, heading: string): string {
	return `<dt>${escapeHtml(heading)}</dt><dd>${escapeHtml(value.label ?? heading)}<br><code>${escapeHtml(value.id)}</code></dd>`;
}

export function form(
	action: string,
	csrf: string,
	label: string,
	options: { attemptId?: string; startCode?: string; secondary?: boolean } = {},
): string {
	let fields = `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`;
	if (options.attemptId)
		fields += `<input type="hidden" name="attempt_id" value="${escapeHtml(options.attemptId)}">`;
	if (options.startCode)
		fields += `<input type="hidden" name="start_code" value="${escapeHtml(options.startCode)}">`;
	const className = options.secondary ? ' class="secondary"' : "";
	return `<form method="post" action="${escapeHtml(action)}">${fields}<button type="submit"${className}>${escapeHtml(label)}</button></form>`;
}

export async function buildPage(
	title: string,
	content: string,
	issuer?: string,
	options: {
		referrerPolicy?: "no-referrer" | "same-origin";
		refreshUrl?: string;
		autoSubmit?: boolean;
	} = {},
): Promise<CoordinatorAuthBrowserPage> {
	try {
		const digest = await globalThis.crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(STYLE),
		);
		const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
		let script = "";
		let scriptPolicy = "";
		if (options.autoSubmit) {
			const scriptDigest = await globalThis.crypto.subtle.digest(
				"SHA-256",
				new TextEncoder().encode(START_SUBMIT_SCRIPT),
			);
			const scriptHash = btoa(String.fromCharCode(...new Uint8Array(scriptDigest)));
			script = `<script>${START_SUBMIT_SCRIPT}</script>`;
			scriptPolicy = `; script-src 'sha256-${scriptHash}'`;
		}
		const refresh = options.refreshUrl
			? `<meta http-equiv="refresh" content="0;url=${escapeHtml(options.refreshUrl)}">`
			: "";
		let images = "'none'";
		if (issuer === GOOGLE_ISSUER)
			images = AUTH_BROWSER_AVATAR_HOSTS[GOOGLE_ISSUER].map((host) => `https://${host}`).join(" ");
		return {
			body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="${options.referrerPolicy ?? "no-referrer"}">${refresh}<title>${escapeHtml(title)} · Codemem</title><style>${STYLE}</style></head><body><main><p class="brand">codemem</p>${content}</main>${script}</body></html>`,
			headers: {
				"Content-Type": "text/html;charset=utf-8",
				"Cache-Control": "no-store",
				"Referrer-Policy": options.referrerPolicy ?? "no-referrer",
				"X-Content-Type-Options": "nosniff",
				"X-Frame-Options": "DENY",
				"Content-Security-Policy": `default-src 'none'; style-src 'sha256-${hash}'; img-src ${images}; form-action 'self'; base-uri 'none'; frame-ancestors 'none'${scriptPolicy}`,
			},
		};
	} catch {
		throw new Error("auth_browser_view_render_failed");
	}
}

/** Fixed text of a flow that isn't an ordinary account link. */
export interface CoordinatorAuthLinkPageText {
	readonly title: string;
	readonly text: string;
}

/** Caller releases this secret-bearing page only after confirmation commits. */
export async function renderAuthLinkCompletionHopPage(
	input: CoordinatorAuthLinkCompletionHopPageInput,
	{ title, text }: CoordinatorAuthLinkPageText = {
		title: "Finishing account link",
		text: "Returning to Codemem on this computer.",
	},
): Promise<CoordinatorAuthBrowserPage> {
	let href: string;
	try {
		const data = record(input);
		if (!data) return invalidInput();
		const destination = ownData(data, "destination", { rejectAccessor: true });
		const attemptId = ownData(data, "attemptId", { rejectAccessor: true });
		const completionSecret = ownData(data, "completionSecret", { rejectAccessor: true });
		const parsed = parseCoordinatorAuthLoopback(destination);
		if (
			!parsed.ok ||
			!isAuthControllerId(attemptId) ||
			typeof completionSecret !== "string" ||
			completionSecret.length !== 43 ||
			!/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(completionSecret)
		)
			return invalidInput();
		// Concatenation preserves the saved literal, including an explicit :80.
		href = `${parsed.destination}?attempt_id=${encodeURIComponent(attemptId)}&completion=${completionSecret}`;
	} catch {
		return invalidInput();
	}
	return buildPage(
		title,
		`<h1>${escapeHtml(title)}…</h1><p>${escapeHtml(text)} If nothing happens, continue below.</p><p class="note">Do not share this link.</p><div class="actions"><a class="link" href="${escapeHtml(href)}" referrerpolicy="no-referrer" rel="noreferrer">Continue on this computer</a></div>`,
		undefined,
		{ refreshUrl: href },
	);
}

/** Presentation only; completion still requires live browser binding and device finalization. */
export async function renderAuthLinkCompletionPage(
	input: CoordinatorAuthLinkCompletionPageInput,
): Promise<CoordinatorAuthBrowserPage> {
	const attemptId = capturePageField(input, "attemptId");
	const state = capturePageField(input, "state");
	if (!isAuthControllerId(attemptId)) return invalidInput();
	if (state === "waiting") {
		const href = `${AUTH_BROWSER_FORM_ACTIONS.completeLink}?attempt_id=${encodeURIComponent(attemptId)}`;
		return buildPage(
			"Waiting for this computer",
			`<h1>Waiting for this computer</h1><p>Finish linking in the Codemem terminal, then check again.</p><div class="actions"><a class="link" href="${escapeHtml(href)}" rel="noreferrer" referrerpolicy="no-referrer">Check again</a></div>`,
		);
	}
	if (state !== "ready") return invalidInput();
	const csrfToken = capturePageField(input, "csrfToken");
	if (!isBrowserCsrfToken(csrfToken)) return invalidInput();
	return buildPage(
		"Finish linking",
		`<h1>Finish linking</h1><p>Your computer confirmed the link. Finish to continue to your account. If you are already signed in, your current session stays unchanged. Sign out first to switch accounts.</p><div class="actions">${form(AUTH_BROWSER_FORM_ACTIONS.completeLink, csrfToken, "Finish linking", { attemptId })}</div>`,
		undefined,
		{ referrerPolicy: "same-origin" },
	);
}

/** Private handoff code stays in hidden form data, never visible copy or provider URLs. */
export async function renderAuthLinkStartPage(
	input: CoordinatorAuthLinkStartPageInput,
	{ title, text }: CoordinatorAuthLinkPageText = {
		title: "Link this device",
		text: "You’ll choose an account and confirm it before linking. Linking does not change project access.",
	},
): Promise<CoordinatorAuthBrowserPage> {
	const attemptId = capturePageField(input, "attemptId");
	const startCode = capturePageField(input, "startCode");
	const csrfToken = captureSigninCsrf(input);
	if (
		!isAuthControllerId(attemptId) ||
		typeof startCode !== "string" ||
		!decodeCoordinatorAuthProof32(startCode)
	)
		return invalidInput();
	return buildPage(
		title,
		`<h1>Connecting to Google…</h1><p>${escapeHtml(text)}</p><p class="note">If nothing happens, continue below. Do not share this page.</p><div class="actions">${form(AUTH_BROWSER_FORM_ACTIONS.startLink, csrfToken, "Continue with Google", { attemptId, startCode })}</div>`,
		undefined,
		{ referrerPolicy: "same-origin", autoSubmit: true },
	);
}

export async function renderAuthSigninPage(
	input: CoordinatorAuthSigninPageInput,
): Promise<CoordinatorAuthBrowserPage> {
	const csrfToken = captureSigninCsrf(input);
	return buildPage(
		"Sign in",
		`<h1>Sign in</h1><p>Sign in to manage your coordinator account.</p><p>Signing in does not enroll a device or change project access.</p><div class="actions">${form(AUTH_BROWSER_FORM_ACTIONS.signIn, csrfToken, "Sign in with Google")}</div>`,
		undefined,
		{ referrerPolicy: "same-origin" },
	);
}

/**
 * Only pass a trusted SDK-produced URL, never a request-nominated URL.
 * The origin and known-key checks protect the anchor, not the OAuth protocol;
 * the denylist cannot detect arbitrary secret values in other parameters.
 */
export async function renderAuthSigninContinuePage(
	input: CoordinatorAuthSigninContinuePageInput,
): Promise<CoordinatorAuthBrowserPage> {
	const authorizationUrl = captureAuthorizationUrl(input);
	return buildPage(
		"Continue sign-in",
		`<h1>Continue sign-in</h1><div class="actions"><a class="link" href="${escapeHtml(authorizationUrl)}" referrerpolicy="no-referrer" rel="noreferrer">Continue to Google</a></div>`,
		undefined,
		{ refreshUrl: authorizationUrl },
	);
}

export async function renderAuthLinkConfirmPage(
	input: CoordinatorAuthLinkConfirmPageInput,
): Promise<CoordinatorAuthBrowserPage> {
	const captured = capture(input);
	let device: CoordinatorAuthBrowserEntity;
	let group: CoordinatorAuthBrowserEntity | undefined;
	let attemptId: string;
	try {
		device = entity(ownData(captured.data, "device", { rejectAccessor: true }), "Device");
		const groupValue = ownData(captured.data, "group", { rejectAccessor: true });
		if (groupValue !== undefined) group = entity(groupValue, "Group");
		const attempt = ownData(captured.data, "attemptId", { rejectAccessor: true });
		if (!isAuthControllerId(attempt)) return invalidInput();
		attemptId = attempt;
	} catch {
		return invalidInput();
	}
	let entities = entityMarkup(captured.identity, "Identity") + entityMarkup(device, "Device");
	if (group) entities += entityMarkup(group, "Group");
	const actions =
		form(AUTH_BROWSER_FORM_ACTIONS.confirmLink, captured.csrfToken, "Link account", { attemptId }) +
		form(AUTH_BROWSER_FORM_ACTIONS.cancelLink, captured.csrfToken, "Cancel linking", {
			attemptId,
			secondary: true,
		});
	return buildPage(
		"Link account",
		`<h1>Link account</h1>${profileMarkup(captured.profile)}<section aria-label="Link details"><h2>Link details</h2><dl>${entities}</dl><p>Linking this account does not change project sharing, memories, or device keys.</p></section><p>Only confirm if you started linking on this computer. Do not share the link used to start this request.</p><div class="actions">${actions}</div>`,
		captured.issuer,
		{ referrerPolicy: "same-origin" },
	);
}

export async function renderCurrentAccountPage(
	input: CoordinatorAuthCurrentAccountPageInput,
): Promise<CoordinatorAuthBrowserPage> {
	const captured = capture(input);
	return buildPage(
		"Account",
		`<p class="eyebrow">Signed in</p><h1>Account</h1>${profileMarkup(captured.profile)}<section aria-label="Identity"><h2>Identity</h2><dl>${entityMarkup(captured.identity, "Identity")}</dl></section><div class="actions">${form(AUTH_BROWSER_FORM_ACTIONS.signOut, captured.csrfToken, "Sign out")}</div>`,
		captured.issuer,
		{ referrerPolicy: "same-origin" },
	);
}

export async function renderAuthBrowserNotice(
	kind:
		| "expired"
		| "unavailable"
		| "signed_out"
		| "link_cancelled"
		| "signin_in_progress"
		| "signin_unavailable"
		| "auth_unavailable",
): Promise<CoordinatorAuthBrowserPage> {
	let title: string;
	let content: string;
	switch (kind) {
		case "link_cancelled":
			title = "Linking cancelled";
			content =
				"<p>No account was linked in this attempt. Return to your terminal to start again.</p>";
			break;
		case "auth_unavailable":
			title = "Sign-in or linking unavailable";
			content = "<p>Return to the flow you started and try again.</p>";
			break;
		case "signin_in_progress":
			title = "Sign-in already in progress";
			content = "<p>Finish the open sign-in or account-link flow before starting another.</p>";
			break;
		case "signin_unavailable":
			title = "Sign-in unavailable";
			content =
				'<p>Sign-in is unavailable. Try again.</p><div class="actions"><a class="link" href="/auth/sign-in">Sign in</a></div>';
			break;
		case "expired":
			title = "Link expired";
			content =
				"<p>This account link has expired. Return to your terminal and start linking again.</p>";
			break;
		case "unavailable":
			title = "Account linking unavailable";
			content =
				"<p>Account linking is unavailable. Return to your terminal and start linking again.</p>";
			break;
		case "signed_out":
			title = "Signed out";
			content =
				'<p>You are signed out.</p><div class="actions"><a class="link" href="/auth/sign-in">Sign in</a></div>';
			break;
		default:
			return invalidInput();
	}
	return buildPage(title, `<h1>${escapeHtml(title)}</h1>${content}`);
}
