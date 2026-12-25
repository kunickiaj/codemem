/**
 * Whether one device may take part in exchanging a Space's memories, read from what this device
 * has cached of the coordinator's answers. It writes nothing and refreshes nothing.
 *
 * Each gate on sync works this out for itself today, and they do not agree. This read gives the
 * one answer they can share, and names every reason behind a refusal. It leaves out what is not
 * the coordinator's to decide: a pairing's own Project filter, and checks on a stored copy such
 * as its privacy.
 */
import type { CoordinatorScope } from "./coordinator-store-contract.js";
import type { Database } from "./db.js";
import { isProjectScopeWithdrawn } from "./project-scope-withdrawal.js";
import {
	arrivalRefusal,
	loadProjectSpaceRules,
	type ProjectSpaceRules,
} from "./project-space-send.js";
import {
	type EffectiveCachedScopeAuthorization,
	getEffectiveCachedScopeAuthorization,
	type PinnedKeyBinding,
	type ScopeMembershipAuthorizationState,
	type ScopeMembershipCacheState,
	scopeAuthorityAllowsPeers,
} from "./scope-membership-cache-read.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import { transitionedTransferAllowed } from "./transitioned-transfer-window.js";

export interface DeliveryQuestion {
	/** Either side of the exchange. A gate that needs both devices asks about each. */
	deviceId: string;
	/** What the coordinator's proof must name. An empty key matches no proof. */
	key: PinnedKeyBinding;
	scopeId: string;
	/**
	 * Every Project name one memory carries, or null to ask about the Space as a whole. An empty
	 * list is a memory that names no Project, which no record admits.
	 */
	projectNames: readonly string[] | null;
	direction: "send" | "receive";
}

/** Why the cached answer is no. */
export type DeliveryDenial =
	/** The Space never leaves this device. */
	| "kept_local"
	/** No coordinator manages the Space, so nothing can prove its members. */
	| "unmanaged"
	/** The Space names a kind of manager this version does not know, and nothing checked a proof. */
	| "unknown_authority"
	| "not_member"
	| "revoked"
	| "space_inactive"
	| "space_unknown"
	| "older_epoch"
	/** This device's own sharing rules refuse the device. */
	| "refused_here"
	/** The membership is cached, and no retained proof matches it and the key. */
	| "unproven"
	/** This device left the Space. */
	| "left_here"
	/** The Project's record does not put it in this Space. */
	| "not_recorded";

/** Why there is no answer yet. The caller keeps its place and asks again. */
export type DeliveryWait =
	/**
	 * A transitioned group's transfers wait for a refresh this process verified, and for proven
	 * membership of this device too, whichever device the question is about.
	 */
	| "window_closed"
	| "records_unconfirmed"
	/** A send of a Project that has never had a record. */
	| "awaiting_first_record";

export interface DeliveryEvidence {
	membershipEpoch: number | null;
	/** The newest Project record the answer rests on, or null when it rests on none. */
	recordRevision: number | null;
	/**
	 * The oldest confirmation the answer rests on. Null when the latest refresh failed, or when
	 * none is recorded. The answer does not depend on its age, so a caller with an age limit
	 * applies it here.
	 */
	confirmedAt: string | null;
}

export type DeliveryDecision = DeliveryEvidence &
	(
		| { answer: "allow" }
		/**
		 * Every reason found, so a caller that accepts one still sees the others. Reasons about the
		 * device's membership come before reasons about the Space.
		 */
		| { answer: "deny"; reasons: readonly DeliveryDenial[] }
		| { answer: "unavailable"; reason: DeliveryWait }
	);

const MEMBERSHIP_DENIALS: Record<
	Exclude<ScopeMembershipAuthorizationState, "authorized">,
	DeliveryDenial
> = {
	not_authorized: "not_member",
	revoked: "revoked",
	scope_inactive: "space_inactive",
	scope_unknown: "space_unknown",
	stale_epoch: "older_epoch",
	policy_denied: "refused_here",
};

/** What is wrong with the Space itself, whoever asks. */
function spaceDenials(scope: CoordinatorScope | null): DeliveryDenial[] {
	if (!scope) return ["space_unknown"];
	const denials: DeliveryDenial[] = [];
	if (scope.status !== "active") denials.push("space_inactive");
	if (!scopeAuthorityAllowsPeers(scope.authority_type)) denials.push("unmanaged");
	else if (!["coordinator", "local"].includes(scope.authority_type))
		denials.push("unknown_authority");
	return denials;
}

/** Every unauthorized answer has a reason here, so none can pass as allowed. */
function membershipDenial(authorization: EffectiveCachedScopeAuthorization): DeliveryDenial | null {
	const { authorized, state, membership } = authorization;
	if (authorized) return null;
	// The proof read answers `not_authorized` for an active membership it could not prove.
	if (state === "authorized" || (state === "not_authorized" && membership?.status === "active"))
		return "unproven";
	return MEMBERSHIP_DENIALS[state];
}

interface RecordAnswer {
	denial: DeliveryDenial | null;
	wait: DeliveryWait | null;
	revision: number | null;
}

const NOT_ASKED: RecordAnswer = { denial: null, wait: null, revision: null };

/** What the Project records say about the memory's names. Without a coordinator, nothing. */
function recordAnswer(
	rules: ProjectSpaceRules | null,
	{ scopeId, projectNames, direction }: DeliveryQuestion,
): RecordAnswer {
	if (!rules || projectNames === null) return NOT_ASKED;
	const revisions = projectNames.flatMap((name) => rules.recordFor(name.trim())?.revision ?? []);
	const revision = revisions.length > 0 ? Math.max(...revisions) : null;
	const names = projectNames.length > 0 ? projectNames : [""];
	const refused = names.filter((name) => arrivalRefusal(rules, scopeId, name) !== null);
	if (refused.length === 0) return { ...NOT_ASKED, revision };
	if (!rules.confirmed) return { ...NOT_ASKED, wait: "records_unconfirmed", revision };
	// A Project that was removed or recorded elsewhere was decided, so a send of it does not wait.
	const undecided = refused.every((name) => name.trim() && !rules.everRecorded(name.trim()));
	if (direction === "send" && undecided)
		return { ...NOT_ASKED, wait: "awaiting_first_record", revision };
	return { ...NOT_ASKED, denial: "not_recorded", revision };
}

/** When the membership was last confirmed, or null while the latest refresh failed. */
function membershipConfirmedAt(states: readonly ScopeMembershipCacheState[]): string | null {
	const confirmations = states.map((state) => (state.last_error ? null : state.last_success_at));
	return oldest(confirmations);
}

/** The oldest of the confirmations, or null when there is none or any of them is missing. */
function oldest(confirmations: readonly (string | null)[]): string | null {
	const known = confirmations.filter((at) => at !== null);
	if (known.length < confirmations.length) return null;
	return known.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
}

/**
 * Whether the device may take part in the exchange. `rules` are the Project records, which a
 * caller deciding many memories loads once. They are read only when the question names Projects.
 */
export function deliveryDecision(
	db: Database,
	question: DeliveryQuestion,
	rules?: ProjectSpaceRules | null,
): DeliveryDecision {
	const { deviceId, scopeId, key } = question;
	const authorization = getEffectiveCachedScopeAuthorization(db, { deviceId, scopeId, ...key });
	const asked = question.projectNames !== null;
	const records = asked && rules === undefined ? loadProjectSpaceRules(db) : (rules ?? null);
	const recorded = recordAnswer(records, question);
	const membershipAt = membershipConfirmedAt(authorization.cacheStates);
	const evidence: DeliveryEvidence = {
		membershipEpoch: authorization.membership?.membership_epoch ?? null,
		recordRevision: recorded.revision,
		confirmedAt: asked && records ? oldest([membershipAt, records.confirmedAt]) : membershipAt,
	};

	const { scope } = authorization;
	const keptLocal = scopeId === LOCAL_DEFAULT_SCOPE_ID || scope?.authority_type === "local";
	const found = [
		keptLocal ? ("kept_local" as const) : null,
		membershipDenial(authorization),
		...spaceDenials(scope),
		isProjectScopeWithdrawn(db, scopeId) ? ("left_here" as const) : null,
		recorded.denial,
	];
	const reasons = [...new Set(found.filter((reason) => reason !== null))];
	if (reasons.length > 0) return { ...evidence, answer: "deny", reasons };
	if (!transitionedTransferAllowed(db, scopeId, { deviceId, ...key }))
		return { ...evidence, answer: "unavailable", reason: "window_closed" };
	if (recorded.wait) return { ...evidence, answer: "unavailable", reason: recorded.wait };
	return { ...evidence, answer: "allow" };
}
