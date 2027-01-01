/**
 * A request to a coordinator route that needs both the admin secret and the signature of a
 * device enrolled in the group. Only known error codes are passed on, so remote text never
 * reaches diagnostics.
 */

import { type AdminWork, sendWithin } from "./admin-work.js";
import { RemoteCoordinatorRequestError } from "./coordinator-actions.js";
import {
	CoordinatorAdminRefusedError,
	coordinatorAdminRefusedHere,
} from "./coordinator-admin-context.js";
import type { AudienceProblem } from "./coordinator-audience-derivation.js";
import { assertCoordinatorUrlAccepted } from "./coordinator-url-policy.js";
import { buildAuthHeaders } from "./sync-auth.js";
import { buildBaseUrl, requestJson } from "./sync-http-client.js";

export interface AccessAdminTarget {
	readonly remoteUrl: string;
	readonly adminSecret: string;
	/** The device that signs. It has to be enrolled in the group that the request is about. */
	readonly device: {
		readonly deviceId: string;
		readonly dbPath: string;
		readonly keysDir?: string;
	};
	readonly timeoutS?: number;
	/** Set for a change that an admin waits for, which goes on after the coordinator's limit. */
	readonly work?: AdminWork;
}

const READ_TIMEOUT_S = 10;
const WRITE_TIMEOUT_S = 30;
/** Not a success. A caller may take what a partial answer leaves out for something that isn't there. */
const PARTIAL_CONTENT = 206;
/**
 * A Team's preview lists each device once for each Space that names the Team, and again for each
 * other Team that has to review it. The coordinator doesn't limit the size of an answer.
 */
const DEFAULT_MAX_RESPONSE_BYTES = 64_000_000;

const SHARED_ERRORS = [
	"admin_not_configured",
	"missing_admin_header",
	"invalid_admin_secret",
	"rate_limited",
	"body_too_large",
	"group_not_found",
	"group_archived",
	"unknown_device",
	"missing_headers",
	"invalid_signature",
	"signature_verification_error",
	"signer_not_current",
	"device_disabled",
	"device_removed",
	"device_revoked",
	"group_not_adopted",
];

export interface CoordinatorAccessEditErrorDetail {
	readonly problem?: string;
	readonly subjectId?: string;
	readonly scopeId?: string;
	readonly spaces?: number;
	readonly changes?: number;
	/** The digest of the plan with which the group was adopted. */
	readonly planDigest?: string;
	/** What the admin can do, always one of the request's `refusalTexts`. */
	readonly guidance?: string;
}

export class CoordinatorAccessEditError extends RemoteCoordinatorRequestError {
	readonly problem?: string;
	readonly subjectId?: string;
	readonly scopeId?: string;
	readonly spaces?: number;
	readonly changes?: number;
	readonly planDigest?: string;
	readonly guidance?: string;
	/**
	 * The request was a write, and nothing says that the coordinator refused it. It may have been
	 * saved, so read the state again before saying that nothing changed.
	 */
	readonly mayHaveApplied: boolean;

	/** `status` is 0 when there was no answer. */
	constructor(
		status: number,
		code: string,
		options: CoordinatorAccessEditErrorDetail & { mayHaveApplied: boolean },
	) {
		super(status, code);
		this.name = "CoordinatorAccessEditError";
		this.mayHaveApplied = options.mayHaveApplied;
		this.problem = options.problem;
		this.subjectId = options.subjectId;
		this.scopeId = options.scopeId;
		this.spaces = options.spaces;
		this.changes = options.changes;
		this.planDigest = options.planDigest;
		this.guidance = options.guidance;
	}
}

export interface SignedAdminRequestOptions {
	/** The request saves something. It gets more time, and its failures say `mayHaveApplied`. */
	readonly write?: boolean;
	readonly maxResponseBytes?: number;
	/** The route's own error codes, next to the ones that every such route has. */
	readonly errorCodes?: readonly string[];
	/** The texts that a refusal may carry as `guidance`. Any other text of an answer is dropped. */
	readonly refusalTexts?: ReadonlySet<string>;
}

const PROBLEMS: Record<AudienceProblem, true> = {
	evidence_incomplete: true,
	entry_invalid: true,
	device_not_enrolled: true,
	device_changed: true,
	device_key_unverified: true,
	ownership_unverified: true,
	identity_unknown: true,
	team_unavailable: true,
	team_choice_changed: true,
	member_not_enrolled: true,
	membership_out_of_date: true,
};

/** The details that each refusal defines. Any other field of an answer is left out. */
const DETAILS: Record<
	string,
	readonly Exclude<keyof CoordinatorAccessEditErrorDetail, "guidance">[]
> = {
	audience_evidence_incomplete: ["problem", "subjectId", "scopeId"],
	audience_too_large: ["spaces", "changes"],
	audience_unavailable: ["scopeId"],
	device_not_returnable: ["subjectId", "scopeId"],
	audience_projects_changed: ["scopeId"],
	group_already_adopted: ["planDigest"],
	member_removed: ["subjectId"],
	member_not_removed: ["subjectId"],
	space_unusable: ["scopeId"],
};

const optionalProblem = (value: unknown) =>
	typeof value === "string" && Object.hasOwn(PROBLEMS, value) ? value : undefined;
const optionalId = (value: unknown) =>
	typeof value === "string" && /^[^\p{Cc}\p{Cf}]{1,256}$/u.test(value) ? value : undefined;
const optionalCount = (value: unknown) => (typeof value === "number" ? value : undefined);

function refusalDetail(
	code: string,
	payload: Record<string, unknown> | null,
): CoordinatorAccessEditErrorDetail {
	const named = DETAILS[code] ?? [];
	const all = {
		problem: optionalProblem(payload?.problem),
		subjectId: optionalId(payload?.subject_id),
		scopeId: optionalId(payload?.scope_id),
		spaces: optionalCount(payload?.spaces),
		changes: optionalCount(payload?.changes),
		planDigest: optionalId(payload?.plan_digest),
	};
	return Object.fromEntries(named.map((name) => [name, all[name]]));
}

function refusal(
	status: number,
	payload: Record<string, unknown> | null,
	{ write = false, errorCodes = [], refusalTexts }: SignedAdminRequestOptions,
): CoordinatorAccessEditError {
	const sent = payload?.error;
	const known =
		typeof sent === "string" && (SHARED_ERRORS.includes(sent) || errorCodes.includes(sent));
	if (!known)
		return new CoordinatorAccessEditError(status, "coordinator_unavailable", {
			mayHaveApplied: write,
		});
	// The coordinator checks its clock before it writes.
	const clearlyRefused = (status >= 400 && status < 500) || sent === "coordinator_clock_wrong";
	return new CoordinatorAccessEditError(status, sent, {
		...refusalDetail(sent, payload),
		...(refusalTexts?.has(payload?.message as string) && { guidance: payload?.message as string }),
		mayHaveApplied: write && !clearlyRefused,
	});
}

/** Throws before anything is sent when this device may not send the admin secret to that URL. */
function assertMaySendAdminSecret(url: string, adminSecret: string): void {
	if (!adminSecret) throw new Error("Admin secret required.");
	if (coordinatorAdminRefusedHere()) throw new CoordinatorAdminRefusedError();
	assertCoordinatorUrlAccepted(url);
}

/** The configured coordinator's URL with the path, which can't move the request to another host. */
function routeUrl(remoteUrl: string, path: string): string {
	const base = buildBaseUrl(remoteUrl);
	const url = `${base}${path}`;
	if (!/^\/(?!\/)/u.test(path) || new URL(url).origin !== new URL(base).origin)
		throw new Error("Coordinator route path required.");
	return url;
}

type SignedAnswer = Promise<{ status: number; payload: Record<string, unknown> }>;

/**
 * Returns a successful answer that carries this request's nonce. Everything else throws
 * `CoordinatorAccessEditError`, except a failure to sign or a URL that is refused here. With
 * `target.work`, a read waits for the coordinator's limit. A save doesn't, because its caller has
 * to check it again before it is sent again.
 */
export function signedAdminRequest(
	target: AccessAdminTarget,
	method: "GET" | "POST",
	path: string,
	body: Record<string, unknown> | undefined,
	options: SignedAdminRequestOptions = {},
): SignedAnswer {
	const send = () => sendSigned(target, method, path, body, options);
	return options.write ? send() : sendWithin(target.work, send);
}

/** Each time with a new signature, because the coordinator takes a signature only once. */
async function sendSigned(
	target: AccessAdminTarget,
	method: "GET" | "POST",
	path: string,
	body: Record<string, unknown> | undefined,
	options: SignedAdminRequestOptions,
): SignedAnswer {
	const url = routeUrl(target.remoteUrl, path);
	assertMaySendAdminSecret(url, target.adminSecret);
	const bodyBytes = Buffer.from(body ? JSON.stringify(body) : "");
	target.work?.countRequest();
	const signed = buildAuthHeaders({ ...target.device, method, url, bodyBytes });
	const write = options.write ?? false;
	const timeoutS = target.timeoutS ?? (write ? WRITE_TIMEOUT_S : READ_TIMEOUT_S);

	let status = 0;
	let payload: Record<string, unknown> | null;
	try {
		[, payload] = await requestJson(method, url, {
			onStatus: (received) => {
				status = received;
			},
			headers: { ...signed, "X-Codemem-Coordinator-Admin": target.adminSecret },
			bodyBytes: body ? bodyBytes : undefined,
			timeoutS,
			maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
		});
	} catch {
		throw new CoordinatorAccessEditError(status, "coordinator_unavailable", {
			mayHaveApplied: write,
		});
	}

	// A success has to carry this request's nonce. A refusal needs none, but not another one.
	const succeeded = status >= 200 && status < 300 && status !== PARTIAL_CONTENT;
	const nonce = payload?.request_nonce;
	if (nonce !== signed["X-Opencode-Nonce"] && (succeeded || nonce !== undefined))
		throw new CoordinatorAccessEditError(status, "coordinator_response_invalid", {
			mayHaveApplied: write,
		});
	if (!succeeded || !payload) throw refusal(status, payload, options);
	return { status, payload };
}
