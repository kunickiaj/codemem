import { createHmac } from "node:crypto";
import { beginLearningReview } from "./learning-review-repository.js";
import { subscriptionModels } from "./learning-subscription.js";
import { configuredObserverSubscription } from "./observer-client.js";
import {
	beginPackDelivery,
	captureDeliveryProof,
	type PackDeliveryStore,
} from "./pack-worker/pack-delivery-proof.js";

const channels = ["question", "notice", "digest"] as const;
export type LearningChannel = (typeof channels)[number];
type PreferenceChange = { channel: LearningChannel; enabled: boolean };
export type LearningPreferenceOperation =
	| { kind: "preferences" }
	| { kind: "setComparisonLimit"; binding: string; limit: number }
	| { kind: "setCorrections"; binding: string; enabled: boolean }
	| { kind: "setAdaptive"; binding: string; enabled: boolean; consent?: string }
	| ({ kind: "setPreference"; ownerBinding: string } & PreferenceChange);

export interface LearningInterruption {
	repositoryIdentity: string;
	displayRevision: string;
	expectedVersion: number;
	channel: LearningChannel;
	sessionKey: string;
	recovery: "active" | "clear" | "unknown";
}

function localDay() {
	const now = new Date();
	return now.getFullYear() * 10000 + (now.getMonth() + 1) * 100 + now.getDate();
}

export function comparisonBudget(store: PackDeliveryStore) {
	const today = localDay();
	const row = store.db
		.prepare<[], { day: number; attempts: number; daily_limit: number; version: number }>(
			"SELECT day,attempts,daily_limit,version FROM local_learning_budget WHERE id=1",
		)
		.get();
	if (!row) return;
	return {
		day: today,
		attempts: row.day >= today ? row.attempts : 0,
		limit: row.daily_limit,
		version: row.version,
		clockPaused: row.day > today,
	};
}

function budgetPreference(
	store: PackDeliveryStore,
	owner: string,
	operation: LearningPreferenceOperation,
) {
	const budget = comparisonBudget(store);
	if (!budget) return;
	const binding = (version: number) => key(owner, "comparison-limit", String(version));
	const { attempts, clockPaused, version, limit } = budget;
	if (operation.kind !== "setComparisonLimit")
		return { attempts, clockPaused, limit, binding: binding(version) };
	if (
		operation.binding !== binding(version) ||
		!Number.isSafeInteger(operation.limit) ||
		operation.limit < 0 ||
		operation.limit > 10000
	)
		return;
	store.db
		.prepare("UPDATE local_learning_budget SET daily_limit=?,version=version+1 WHERE id=1")
		.run(operation.limit);
	return { attempts, clockPaused, limit: operation.limit, binding: binding(version + 1) };
}

function deliveryOwner(store: PackDeliveryStore) {
	const id = store.db.prepare("SELECT store_id FROM store_identity WHERE id = 1").pluck().get();
	if (typeof id !== "string" || !id) throw new Error("learning_delivery_unavailable");
	// A session can visit several repositories. Neither a project change nor
	// switching away and back to the same actor should refresh the daily budget.
	return createHmac("sha256", id)
		.update(JSON.stringify(["learning-delivery", captureDeliveryProof(store).actorId]))
		.digest("hex");
}

function key(owner: string, ...parts: string[]) {
	return createHmac("sha256", owner).update(JSON.stringify(parts)).digest("hex");
}

function enabled(store: PackDeliveryStore, owner: string, channel: LearningChannel) {
	return !!store.db
		.prepare("SELECT 1 FROM project_learning_delivery_channels WHERE owner_key = ? AND channel = ?")
		.get(owner, channel);
}

type Member = Pick<LearningInterruption, "displayRevision" | "expectedVersion">;
type Context = Omit<LearningInterruption, keyof Member>;
type ShadowDigest = Omit<Context, "channel"> & {
	timing: "working" | "pause" | "idle" | "unknown";
	members: readonly Member[];
};

function eligibleMembers(
	store: PackDeliveryStore,
	owner: string,
	repository: string,
	members: readonly Member[],
) {
	const review = beginLearningReview(store, repository);
	const seen = store.db.prepare(`SELECT 1 FROM project_learning_delivery_slots
		WHERE owner_key=@owner AND lesson_evidence_key=@evidence
		UNION ALL SELECT 1 FROM project_learning_digest_members
		WHERE owner_key=@owner AND lesson_evidence_key=@evidence LIMIT 1`);
	const fresh = new Map<string, string>();
	let expires = Infinity;
	for (const { displayRevision, expectedVersion } of members) {
		const proposal = review.pendingDelivery(displayRevision, expectedVersion);
		if (!proposal) return null;
		const evidence = key(owner, "lesson", proposal.lessonId, proposal.evidenceId);
		if (fresh.has(evidence) || seen.get({ owner, evidence })) continue;
		expires = Math.min(expires, proposal.expires);
		fresh.set(evidence, displayRevision);
	}
	return { fresh, expires };
}

function reserveAdditional(store: PackDeliveryStore, owner: string, additional: string[]) {
	if (!additional.length) return;
	const insert = store.db.prepare(
		"INSERT INTO project_learning_digest_members(owner_key,lesson_evidence_key) VALUES (?,?)",
	);
	for (const evidence of additional) {
		if (insert.run(owner, evidence).changes !== 1) throw new Error("learning_digest_incomplete");
	}
}

function reserveCurrent(
	store: PackDeliveryStore,
	owner: string,
	request: Context,
	members: readonly Member[],
) {
	const { channel, sessionKey, repositoryIdentity } = request;
	if (request.recovery !== "clear" || !sessionKey.trim() || sessionKey !== sessionKey.trim())
		return [];
	if (!enabled(store, owner, channel)) return [];
	const selection = eligibleMembers(store, owner, repositoryIdentity, members);
	if (!selection || selection.fresh.size < Math.min(2, members.length)) return [];
	const [first, ...additional] = selection.fresh.keys();
	if (!first || !(Date.now() < selection.expires)) return [];
	const reservation = {
		owner,
		day: localDay(),
		session: key(owner, "session", sessionKey),
		evidence: first,
	};
	const result = store.db
		.prepare(`INSERT INTO project_learning_delivery_slots
		(owner_key, session_key, lesson_evidence_key, local_day)
		SELECT @owner, @session, @evidence, @day
		WHERE (SELECT count(*) FROM project_learning_delivery_slots
			WHERE owner_key = @owner AND local_day = @day) < 2
		ON CONFLICT DO NOTHING`)
		.run(reservation);
	if (result.changes !== 1) return [];
	reserveAdditional(store, owner, additional);
	if (!(Date.now() < selection.expires) || localDay() !== reservation.day)
		throw new Error("learning_delivery_window_changed");
	return [...selection.fresh.values()];
}

export function discoveryOwner(store: PackDeliveryStore) {
	return key(deliveryOwner(store), "local-discovery", JSON.stringify(captureDeliveryProof(store)));
}

export const localComparisonPolicy = "observation-v1-high";

function comparisonProof(binding: string, provider: string, model: string) {
	return key(binding, "new-same-repository-v1", provider, model, localComparisonPolicy);
}

function comparisonOffer(binding: string) {
	const provider = configuredObserverSubscription();
	if (!provider) return null;
	const model = subscriptionModels[provider];
	const consent = comparisonProof(binding, provider, model);
	return { provider, model, consent };
}

/** Under the owner lock, permanently revoke a grant on a subscription or policy mismatch. */
export function currentComparisonSubscription(store: PackDeliveryStore, version: number) {
	const { db } = store;
	if (!db.inTransaction) throw new Error("learning_delivery_requires_immediate_transaction");
	const owner = discoveryOwner(store);
	const grant = db
		.prepare<[number, string], string | null>(`SELECT d.comparison_grant
		FROM local_learning_discovery d JOIN local_adaptive_learning p ON p.id=d.id
		WHERE p.enabled=1 AND p.version=d.preference AND d.preference=? AND d.owner=?`)
		.pluck()
		.get(version, owner);
	if (!grant) return null;
	const offer = comparisonOffer(key(owner, "comparison-grant", String(version)));
	if (offer?.consent === grant) return { provider: offer.provider, model: offer.model };
	// NULL means local-only. An empty grant cannot authorize comparisons but preserves the warning.
	db.prepare(
		"UPDATE local_learning_discovery SET comparison_grant='',correction_grant=NULL WHERE id=1",
	).run();
	return null;
}

function correctionPreference(
	store: PackDeliveryStore,
	adaptive: string,
	grant: string,
	operation: LearningPreferenceOperation,
) {
	const row = store.db
		.prepare<[], { correction_grant: string | null; correction_version: number }>(
			"SELECT correction_grant,correction_version FROM local_learning_discovery WHERE id=1",
		)
		.get();
	if (!row || !Number.isSafeInteger(row.correction_version)) return null;
	const proof = (version: number) =>
		key(grant, "verified-workflow-corrections-v1", String(version));
	const status = (version: number, enabled: boolean) => ({
		enabled,
		reviewed: version > 0,
		binding: key(adaptive, "correction-display", proof(version), String(enabled)),
	});
	const version = row.correction_version;
	const current = status(version, version > 0 && row.correction_grant === proof(version));
	if (operation.kind !== "setCorrections") return current;
	if (
		operation.binding !== current.binding ||
		current.enabled === operation.enabled ||
		!Number.isSafeInteger(version + 1)
	)
		return null;
	store.db
		.prepare(`UPDATE local_learning_discovery SET correction_grant=?,correction_version=?
		WHERE id=1`)
		.run(operation.enabled ? proof(version + 1) : null, version + 1);
	return status(version + 1, operation.enabled);
}

function adaptiveStatus(
	store: PackDeliveryStore,
	version: number,
	enabled: boolean,
	binding: string,
	operation: LearningPreferenceOperation,
) {
	if (!enabled) {
		const subscription = comparisonOffer(key(discoveryOwner(store), "comparison-display", binding));
		return { binding, enabled, ...(subscription && { subscription }) };
	}
	const active = store.db
		.prepare<[number, string], { comparison_grant: string | null }>(
			"SELECT comparison_grant FROM local_learning_discovery WHERE id=1 AND preference=? AND owner=?",
		)
		.get(version, discoveryOwner(store));
	if (!active) {
		store.db
			.prepare(`UPDATE local_learning_discovery SET correction_grant=NULL,correction_version=correction_version+1
			WHERE id=1 AND correction_grant IS NOT NULL`)
			.run();
		return { binding, enabled, discoveryPaused: true };
	}
	if (active.comparison_grant === null) return { binding, enabled };
	const subscription = currentComparisonSubscription(store, version);
	if (subscription) {
		const corrections = correctionPreference(store, binding, active.comparison_grant, operation);
		return { binding, enabled, subscription, ...(corrections && { corrections }) };
	}
	return { binding, enabled, comparisonPaused: true };
}

function preferenceOwnerBinding(store: PackDeliveryStore, owner: string) {
	return key(
		owner,
		"viewer-preferences",
		JSON.stringify(captureDeliveryProof(store)),
		String(store.identityChangeCount?.() ?? 0),
	);
}

function adaptiveBinding(ownerBinding: string, version: number) {
	return key(ownerBinding, "adaptive-learning", String(version));
}

export function comparisonDisplayBinding(store: PackDeliveryStore, version: number) {
	return adaptiveBinding(preferenceOwnerBinding(store, deliveryOwner(store)), version);
}

function adaptivePreference(
	store: PackDeliveryStore,
	ownerBinding: string,
	operation: LearningPreferenceOperation,
):
	| (ReturnType<typeof adaptiveStatus> & {
			corrections?: NonNullable<ReturnType<typeof correctionPreference>>;
	  })
	| null {
	const row = store.db
		.prepare<[], { version: number; enabled: number }>(
			"SELECT version,enabled FROM local_adaptive_learning WHERE id=1",
		)
		.get();
	const version = row?.version ?? 0;
	const binding = (v: number) => adaptiveBinding(ownerBinding, v);
	const enabled = row?.enabled === 1;
	if (operation.kind !== "setAdaptive") {
		const status = adaptiveStatus(store, version, enabled, binding(version), operation);
		if (operation.kind === "setCorrections" && !("corrections" in status)) return null;
		return status;
	}
	if (operation.binding !== binding(version)) return null;
	// A redundant enable would clear pending observations and move the opt-in boundary.
	if (enabled && operation.enabled) return null;
	const offer =
		operation.consent &&
		comparisonOffer(key(discoveryOwner(store), "comparison-display", operation.binding));
	if (operation.consent && (!operation.enabled || !offer || offer.consent !== operation.consent))
		return null;
	// Keep the disabled row so an old tab cannot replay its original opt-in.
	store.db
		.prepare(`INSERT INTO local_adaptive_learning(id,enabled,version)
		VALUES(1,?,1) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,version=version+1`)
		.run(Number(operation.enabled));
	if (operation.enabled) {
		// The Viewer and worker can run in different processes. Pin the cutoff here.
		const owner = discoveryOwner(store);
		const grant = offer
			? comparisonProof(
					key(owner, "comparison-grant", String(version + 1)),
					offer.provider,
					offer.model,
				)
			: null;
		store.db
			.prepare(`INSERT INTO local_learning_discovery
			(id, preference, owner, started_at, after_id, comparison_grant)
			VALUES (1, ?, ?, ?, COALESCE((SELECT MAX(id) FROM memory_items), 0), ?)`)
			.run(version + 1, owner, new Date().toISOString(), grant);
	}
	return adaptiveStatus(store, version + 1, operation.enabled, binding(version + 1), operation);
}

/** Internal only. A slot permits one attempt, never a delivery or acceptance claim. */
export function beginLearningDelivery(store: PackDeliveryStore) {
	const guard = beginPackDelivery(store);
	const owner = deliveryOwner(store);
	const list = () => channels.filter((channel) => enabled(store, owner, channel));
	function set({ channel, enabled }: PreferenceChange) {
		const sql = enabled
			? "INSERT INTO project_learning_delivery_channels(owner_key,channel) VALUES (?,?) ON CONFLICT DO NOTHING"
			: "DELETE FROM project_learning_delivery_channels WHERE owner_key = ? AND channel = ?";
		store.db.prepare(sql).run(owner, channel);
	}
	function current<T>(use: () => T) {
		if (store.db.inTransaction) throw new Error("learning_delivery_requires_immediate_transaction");
		return store.db
			.transaction(() => {
				guard.assertCurrent();
				const result = use();
				guard.assertCurrent();
				return result;
			})
			.immediate();
	}
	return {
		enabledChannels() {
			return current(list);
		},
		setChannel(change: PreferenceChange) {
			return current(() => set(change));
		},
		preferences(operation: LearningPreferenceOperation) {
			return current(() => {
				// The storage key survives an Identity round trip. The write binding does not.
				const ownerBinding = preferenceOwnerBinding(store, owner);
				const budget = budgetPreference(store, ownerBinding, operation);
				if (operation.kind === "setComparisonLimit" && !budget) return null;
				if (operation.kind === "setPreference") {
					if (operation.ownerBinding !== ownerBinding) return null;
					set(operation);
				}
				const adaptive = adaptivePreference(store, ownerBinding, operation);
				if (!adaptive) return null;
				// Only for reconnecting in-memory notices. Writes require the rotating binding.
				const noticeOwner = key(owner, "viewer-passage-notices");
				return { ownerBinding, noticeOwner, enabledChannels: list(), adaptive, budget };
			});
		},
		reserve(request: LearningInterruption) {
			return current(() => reserveCurrent(store, owner, request, [request]).length === 1);
		},
		/** Shadow only. The returned handles are the entire reserved membership. */
		reserveShadowDigest(request: ShadowDigest): string[] {
			const { members, timing } = request;
			if (timing !== "idle" || members.length < 2 || members.length > 20) return [];
			return current(() =>
				reserveCurrent(store, owner, { ...request, channel: "digest" }, members),
			);
		},
	};
}
