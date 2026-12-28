/**
 * Replaces secrets in captured events before they are stored and before they reach
 * the observer model.
 *
 * Captured events are raw command output and tool arguments, so they need rules that
 * memories don't: variable names with a prefix, quoted JSON keys, authorization headers
 * and URL passwords. Those rules stay out of `DEFAULT_RULES`, which also run on memories
 * received from other devices.
 */

import {
	type DelegatedBriefContext,
	readFlatCaptureContext,
	withRedactedBrief,
} from "./capture-context.js";
import { readCodememConfigFile } from "./observer-config.js";
import { containsPrivateMarker, stripPrivateValues } from "./private-text.js";
import {
	DEFAULT_RULES,
	loadScannerOptionsFromConfig,
	type ScanDetection,
	type ScannerOptions,
	type SecretRule,
	SecretScanner,
} from "./secret-scanner.js";

/** A name or property path such as `options.tokenProvider` or `my-app-credentials`. */
const NAME_OR_PROPERTY_PATH = /^[A-Za-z_$]+(?:[.-][A-Za-z_$]+)*$/;

/** A value of 20 or more token characters, with the rest of it up to a delimiter. */
const LONG_VALUE = String.raw`([A-Za-z0-9+/=_.~-]{20,}[^\s"'\x60\\,;&|<>(){}[\]]*)`;

const CAPTURE_ONLY_RULES: SecretRule[] = [
	{
		// No word boundary before the name, so MY_API_TOKEN and clientSecret match. The quotes
		// may be escaped, because JSON is often captured inside another JSON string.
		kind: "named_secret",
		pattern: new RegExp(
			String.raw`(?:secret|token|password|passwd|credentials?|(?:api|access|private|secret)[_-]?key)(?:\\*["'])?\s*(?::?=>?|:)\s*(?:\\*["'])?${LONG_VALUE}`,
			"gi",
		),
		minEntropy: 3,
		redactGroup: 1,
		ignore: NAME_OR_PROPERTY_PATH,
	},
	{
		kind: "authorization_header",
		pattern: new RegExp(
			String.raw`(?:\bbearer|\bauthorization(?:\\*["'])?\s*:\s*(?:\\*["'])?basic)[ \t]+${LONG_VALUE}`,
			"gi",
		),
		minEntropy: 3,
		redactGroup: 1,
		ignore: NAME_OR_PROPERTY_PATH,
	},
	{
		// A password that starts with $, { or < is a placeholder.
		kind: "url_password",
		pattern: /:\/\/[^\s:/@"'\\]{0,256}:(?![${<])([^\s/@"'\\]{8,256})@/g,
		minEntropy: 2.5,
		redactGroup: 1,
		ignore: NAME_OR_PROPERTY_PATH,
	},
];

/**
 * Default rules whose search is unlimited. An event can be as large as the Viewer accepts
 * and hold text from anywhere, so here a key block ends at the next header and a JWT part
 * has a maximum length. Otherwise many starts without an end take quadratic time.
 */
const CAPTURE_PATTERNS: Record<string, RegExp> = {
	pem_private_key:
		/-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----(?:[^-]|-(?!----BEGIN ))+?-----END (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/g,
	jwt: /\beyJ[A-Za-z0-9_-]{10,2048}\.eyJ[A-Za-z0-9_-]{10,16384}\.[A-Za-z0-9_-]{10,}/g,
};

const CAPTURE_RULES: SecretRule[] = [
	...DEFAULT_RULES.map((rule) => ({
		...rule,
		pattern: CAPTURE_PATTERNS[rule.kind] ?? rule.pattern,
	})),
	...CAPTURE_ONLY_RULES,
];

/** Text that was already replaced, so that a second scan changes nothing. */
const REDACTION_MARKER = /^\[REDACTED(?::[^\]\s]+)?\]$/;

/** The scanner for captured events, with the user's own rules and allowlist. */
export function createCaptureScanner(options: ScannerOptions = {}): SecretScanner {
	const allowlist = [...(options.allowlist ?? []), REDACTION_MARKER];
	return new SecretScanner({ ...options, allowlist }, CAPTURE_RULES);
}

/** For callers that hold a database connection but no store. */
export function captureScannerFromConfig(): SecretScanner {
	return createCaptureScanner(loadScannerOptionsFromConfig(readCodememConfigFile()));
}

export interface CapturedContent {
	payload: Record<string, unknown>;
	/** Provenance already checked against the payload as it arrived, or null. */
	captureContext: DelegatedBriefContext | null;
}

function logRedactions(detections: ScanDetection[]): void {
	if (process.env.CODEMEM_DEBUG !== "1" || detections.length === 0) return;
	const summary = detections.map((d) => `${d.kind}=${d.count}`).join(",");
	process.stderr.write(`[codemem] secret_scanner redacted captured event detections=${summary}\n`);
}

/**
 * Replace secrets in a captured payload. Provenance must be checked before this call: a
 * null context stays null, whatever its sender claimed about the redacted text.
 */
export function redactCapturedContent(
	{ payload, captureContext }: CapturedContent,
	scanner: SecretScanner,
): CapturedContent {
	// Private text can split a secret, and readers remove it later. Scan what they will see.
	const { value, detections } = scanner.redactValue(stripPrivateValues(payload));
	const found =
		detections.length > 0 || !containsPrivateMarker(payload)
			? detections
			: scanner.redactValue(payload).detections;
	if (found.length === 0) return { payload, captureContext };
	logRedactions(found);
	return withRedactedBrief(value as Record<string, unknown>, captureContext);
}

/** The same for an event that carries its provenance beside its payload fields. */
export function redactCapturedEvent(
	event: Record<string, unknown>,
	scanner: SecretScanner,
): Record<string, unknown> {
	const { capture_context: _claimed, ...payload } = event;
	const redacted = redactCapturedContent(
		{ payload, captureContext: readFlatCaptureContext(event) },
		scanner,
	);
	if (!redacted.captureContext) return redacted.payload;
	return { ...redacted.payload, capture_context: redacted.captureContext };
}
