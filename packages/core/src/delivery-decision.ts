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
import { isReservedSpaceId } from "./reserved-space-ids.js";
import {
	type EffectiveCachedScopeAuthorization,
	getEffectiveCachedScopeAuthorization,
	type PinnedKeyBinding,
	type ScopeMembershipCacheAuthority,
	type ScopeMembershipCacheState,
	scopeAuthorityAllowsPeers,
} from "./scope-membership-cache-read.js";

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
	/** Counts only access recorded under this coordinator and group. Any, when left out. */
	authority?: ScopeMembershipCacheAuthority;
}

/** Why the cached answer is no. */
export type DeliveryDenial =
	/** The Space never leaves this device, whatever the stored record of it says. */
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
	| "records_unconfirmed"
	/** A send of a Project that has never had a record. */
	| "awaiting_first_record";

export interface DeliveryEvidence {
	/** The Space as this answer read it. Reading it again later could show a newer one. */
	space: CoordinatorScope | null;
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
		 * Every reason found, so a caller that accepts one still sees the others. The first
		 * is the one the membership read itself would give.
		 */
		| { answer: "deny"; reasons: readonly DeliveryDenial[] }
		| { answer: "unavailable"; reason: DeliveryWait }
	);

/**
 * Everything the cached access rows say against the device or the Space, each checked on its own.
 * The first is the reason the membership read itself would give. A proof is looked at only for a
 * membership nothing else denies, so a longer list can leave out `unproven`.
 */
function accessDenials(authorization: EffectiveCachedScopeAuthorization): DeliveryDenial[] {
	const { state, membership, scope, epoch } = authorization;
	const status = membership?.status;
	const checks: Array<[DeliveryDenial, boolean]> = [
		["refused_here", state === "policy_denied"],
		["not_member", !membership],
		["revoked", status === "revoked"],
		["space_inactive", scope !== null && scope.status !== "active"],
		["space_unknown", !scope],
		["older_epoch", epoch.stale],
		["not_member", status !== "active" && status !== "revoked"],
	];
	const denials = checks.filter(([, denied]) => denied).map(([reason]) => reason);
	// Nothing else explains the refusal, so no unauthorized answer can pass as allowed.
	if (denials.length === 0 && !authorization.authorized) return ["unproven"];
	return denials;
}

/** What the Space's kind of manager rules out. */
function managerDenial(authority: string | undefined): DeliveryDenial | null {
	if (!authority || authority === "coordinator" || authority === "local") return null;
	return scopeAuthorityAllowsPeers(authority) ? "unknown_authority" : "unmanaged";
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
	const confirmations = states.map(({ last_error, last_success_at }) =>
		last_error?.trim() ? null : last_success_at,
	);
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
	const { deviceId, scopeId, key, authority } = question;
	const member = { deviceId, scopeId, ...key, authority };
	const authorization = getEffectiveCachedScopeAuthorization(db, member);
	const { scope } = authorization;
	const asked = question.projectNames !== null;
	const records = asked && rules === undefined ? loadProjectSpaceRules(db) : (rules ?? null);
	const recorded = recordAnswer(records, question);
	const membershipAt = membershipConfirmedAt(authorization.cacheStates);
	const evidence: DeliveryEvidence = {
		space: scope,
		membershipEpoch: authorization.membership?.membership_epoch ?? null,
		recordRevision: recorded.revision,
		confirmedAt: asked && records ? oldest([membershipAt, records.confirmedAt]) : membershipAt,
	};

	const keptLocal = isReservedSpaceId(scopeId) || scope?.authority_type === "local";
	const found = [
		keptLocal ? ("kept_local" as const) : null,
		...accessDenials(authorization),
		managerDenial(scope?.authority_type),
		isProjectScopeWithdrawn(db, scopeId) ? ("left_here" as const) : null,
		recorded.denial,
	];
	const reasons = [...new Set(found.filter((reason) => reason !== null))];
	if (reasons.length > 0) return { ...evidence, answer: "deny", reasons };
	if (recorded.wait) return { ...evidence, answer: "unavailable", reason: recorded.wait };
	return { ...evidence, answer: "allow" };
}

/** One device and its key in a Space, without asking about any memory. */
export type SpaceQuestion = Omit<DeliveryQuestion, "projectNames" | "direction">;

/** The answer about the Space as a whole. It is the same in both directions. */
export function spaceDecision(db: Database, question: SpaceQuestion): DeliveryDecision {
	return deliveryDecision(db, { ...question, projectNames: null, direction: "send" });
}

/**
 * Why a gate refuses, or an empty list when it lets the exchange go on. `accepted` names the
 * denials that gate lets pass today, each of which is a difference from the shared decision.
 * An answer that must wait is not a refusal, so a gate that can pause checks for it itself.
 */
export function refusals(
	decision: DeliveryDecision,
	accepted: readonly DeliveryDenial[],
): readonly DeliveryDenial[] {
	if (decision.answer !== "deny") return [];
	return decision.reasons.filter((reason) => !accepted.includes(reason));
}

/**
 * What sending accepts of the shared decision's refusals. Every sender accepts a Space whose kind of
 * manager this version doesn't know. A push, and the choice of a relay path, also go on when this
 * device left the Space: `decideSend` drops its content there, and a removal must still get out.
 */
const ACCEPTED_WHEN_SENDING: Record<"read" | "push", readonly DeliveryDenial[]> = {
	read: ["unknown_authority"],
	push: ["unknown_authority", "left_here"],
};

/** Why this device may not send in the Space: in answer to a peer's `read`, or as its own `push`. */
export function sendingRefusals(
	decision: DeliveryDecision,
	sending: "read" | "push",
): readonly DeliveryDenial[] {
	return refusals(decision, ACCEPTED_WHEN_SENDING[sending]);
}
