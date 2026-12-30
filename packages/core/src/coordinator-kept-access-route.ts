import type { Context, Hono } from "hono";
import {
	type Fields,
	hasOnly,
	isFields,
	isText,
	serveAccessRoute,
} from "./coordinator-access-edit-route.js";
import type {
	DirectEntry,
	KeepAccessRequest,
	KeptAccessOperations,
} from "./coordinator-kept-access.js";
import type { CoordinatorSignedRouteDeps } from "./coordinator-signed-route.js";
import type { CoordinatorEnrollment } from "./coordinator-store-contract.js";

export const KEPT_ACCESS_PATH = "/v1/admin/groups/:group_id/kept-access";

const isWhole = (value: unknown): value is number =>
	Number.isSafeInteger(value) && (value as number) >= 0;

const ENTRY_FIELDS = [
	"scope_id",
	"device_id",
	"key_fingerprint",
	"ownership_binding_id",
	"membership_epoch",
	"audience_revision",
];

/** Checks the form only. The store compares the values with what it has. */
function entryFrom(value: unknown): DirectEntry | null {
	if (!isFields(value) || !hasOnly(value, ENTRY_FIELDS)) return null;
	const { scope_id: scopeId, device_id: deviceId, key_fingerprint: keyFingerprint } = value;
	const { ownership_binding_id: ownershipBindingId, membership_epoch: membershipEpoch } = value;
	if (!isText(scopeId) || !isText(deviceId) || !isText(keyFingerprint)) return null;
	if (ownershipBindingId !== null && !isText(ownershipBindingId)) return null;
	const { audience_revision: audienceRevision } = value;
	if (!isWhole(membershipEpoch) || !isWhole(audienceRevision)) return null;
	const entry = { scopeId, deviceId, keyFingerprint, ownershipBindingId };
	return { ...entry, membershipEpoch, audienceRevision };
}

const KEEP_FIELDS = ["identity_id", "reviewed_removal", "removal_seq", "entries"];

function requestFrom(
	body: Fields,
	groupId: string,
	caller: CoordinatorEnrollment,
): KeepAccessRequest | null {
	const { identity_id: identityId, reviewed_removal: reviewedRemoval, entries: list } = body;
	const { removal_seq: removalSeq } = body;
	if (!hasOnly(body, KEEP_FIELDS) || !isText(identityId) || !Array.isArray(list)) return null;
	if (!isWhole(reviewedRemoval) || !isWhole(removalSeq)) return null;
	const entries = list.map(entryFrom).filter((entry) => entry !== null);
	if (entries.length === 0 || entries.length !== list.length) return null;
	const signedBy = { deviceId: caller.device_id, publicKey: caller.public_key };
	return { groupId, identityId, reviewedRemoval, removalSeq, entries, signedBy };
}

const serve = (
	c: Context,
	deps: CoordinatorSignedRouteDeps,
	answer: (call: {
		operations: KeptAccessOperations;
		groupId: string;
		caller: CoordinatorEnrollment;
		body: Fields;
	}) => Promise<Fields | "invalid" | "unavailable">,
) => {
	const invalid = () => c.json({ error: "kept_access_invalid" }, 400);
	const unavailable = () => c.json({ error: "kept_access_unavailable" }, 503);
	return serveAccessRoute(c, deps, {
		invalid,
		unavailable,
		answer: async ({ store, groupId, caller, body }) => {
			const operations = store.keptAccess;
			const json = operations
				? await answer({ operations, groupId, caller, body })
				: ("unavailable" as const);
			if (json === "invalid") return invalid();
			if (json === "unavailable") return unavailable();
			return c.json({
				group_id: groupId,
				...json,
				request_nonce: c.req.header("X-Opencode-Nonce"),
			});
		},
	});
};

/** Reads and stores which own entries an admin kept after a removal. Neither changes access. */
export function registerCoordinatorKeptAccessRoutes(
	app: Hono,
	deps: CoordinatorSignedRouteDeps,
): void {
	app.get(KEPT_ACCESS_PATH, (c) =>
		serve(c, deps, async ({ operations, groupId }) => {
			const view = await operations.read(groupId);
			if (view.kind === "refused") return "unavailable";
			return {
				removals: view.removals.map(({ identityId, number }) => ({
					identity_id: identityId,
					number,
				})),
				entries: view.entries.map((entry) => ({
					scope_id: entry.scopeId,
					device_id: entry.deviceId,
					key_fingerprint: entry.keyFingerprint,
					ownership_binding_id: entry.ownershipBindingId,
					membership_epoch: entry.membershipEpoch,
					audience_revision: entry.audienceRevision,
					kept_for: entry.keptFor,
				})),
			};
		}),
	);
	app.post(KEPT_ACCESS_PATH, (c) =>
		serve(c, deps, async ({ operations, groupId, caller, body }) => {
			const request = requestFrom(body, groupId, caller);
			if (!request) return "invalid";
			const result = await operations.keep(request);
			if (result.kind === "refused") return "unavailable";
			return {
				stored: result.stored.map(({ scopeId, deviceId }) => ({
					scope_id: scopeId,
					device_id: deviceId,
				})),
			};
		}),
	);
}
