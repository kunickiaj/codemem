import { createHmac } from "node:crypto";
import { beginLearningReview } from "./learning-review-repository.js";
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

function reserveCurrent(store: PackDeliveryStore, owner: string, request: LearningInterruption) {
	const { channel, sessionKey, displayRevision, expectedVersion, repositoryIdentity } = request;
	if (request.recovery !== "clear" || !sessionKey.trim() || sessionKey !== sessionKey.trim())
		return false;
	if (!enabled(store, owner, channel)) return false;
	const review = beginLearningReview(store, repositoryIdentity);
	const proposal = review.getCurrent(displayRevision);
	if (proposal?.channel !== "review") return false;
	const state = review.getState(displayRevision);
	if (
		state?.status !== "pending" ||
		state.version !== expectedVersion ||
		state.approvalNeedsRefresh
	)
		return false;
	const reservation = {
		owner,
		day: localDay(),
		session: key(owner, "session", sessionKey),
		evidence: key(owner, "lesson", proposal.lessonId, proposal.evidenceId),
	};
	const result = store.db
		.prepare(`INSERT INTO project_learning_delivery_slots
		(owner_key, session_key, lesson_evidence_key, local_day)
		SELECT @owner, @session, @evidence, @day
		WHERE (SELECT count(*) FROM project_learning_delivery_slots
			WHERE owner_key = @owner AND local_day = @day) < 2
		ON CONFLICT DO NOTHING`)
		.run(reservation);
	return result.changes === 1;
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
				const ownerBinding = key(
					owner,
					"viewer-preferences",
					JSON.stringify(captureDeliveryProof(store)),
					String(store.identityChangeCount?.() ?? 0),
				);
				if (operation.kind === "setPreference") {
					if (operation.ownerBinding !== ownerBinding) return null;
					set(operation);
				}
				return { ownerBinding, enabledChannels: list() };
			});
		},
		reserve(request: LearningInterruption) {
			return current(() => reserveCurrent(store, owner, request));
		},
	};
}
