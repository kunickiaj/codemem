/**
 * A coordinator group can refuse this device as a whole, because it was disabled, removed or
 * blocked there. This module decides which answers count as that, and what ends it again. A stored
 * refusal only hides received copies (space-read-denials.ts). It never deletes or ends anything.
 */
import {
	type CoordinatorSyncConfig,
	coordinatorEnabled,
	readCoordinatorSyncConfig,
} from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import {
	listProvenGrants,
	type ProvenGrant,
	type ScopeMembershipCacheAuthority,
} from "./scope-membership-cache-read.js";
import {
	dropRefreshesUnderWay,
	raiseAccessRevision,
	readAccessRevision,
	recordAccessRestored,
} from "./scope-membership-evidence.js";
import { type GroupViewSpace, normalizeGroupView } from "./scope-membership-snapshot.js";
import {
	askCoordinator,
	authorityId,
	canProveAccess,
	currentSigner,
	type RequestSigner,
	requireSuccess,
	type ScopeMembershipRequest,
	type SignedAnswer,
	type SigningOptions,
} from "./signed-coordinator-get.js";
import { deleteGroupDenial, hasGroupDenial, storeGroupDenial } from "./space-read-denials.js";

const REASONS: ReadonlySet<unknown> = new Set([
	"device_disabled",
	"device_removed",
	"device_revoked",
]);
/** A view is read from many rows, so it gets longer than one member list. */
const VIEW_TIMEOUT_S = 10;

/** The group that a signed request asks about, and how it is signed. */
export interface GroupRequest extends SigningOptions {
	baseUrl: string;
	authority: ScopeMembershipCacheAuthority;
	newRequest: () => ScopeMembershipRequest;
}

/** This device's request got a refusal that names it. The message is that of any other `403`. */
export class DeviceRefusedError extends Error {
	constructor(
		readonly reason: string,
		readonly signer: RequestSigner,
	) {
		super("Coordinator membership snapshot failed (403)");
		this.name = "DeviceRefusedError";
	}
}

/** Whether the answer names this request, this group, this device and the key that signed. */
function namesRequest(
	{ payload, signer }: SignedAnswer,
	{ groupId, nonce }: { groupId: string; nonce: string },
): boolean {
	return (
		signer.keyId !== null &&
		payload?.request_nonce === nonce &&
		payload.group_id === groupId &&
		payload.device_id === signer.deviceId &&
		payload.key_id === signer.keyId
	);
}

/**
 * Reads the Space list or a member list. Throws `DeviceRefusedError` for a refusal of the whole
 * device that names this request, and the ordinary error for every other failure.
 */
export async function getMemberships(
	db: Database,
	path: string,
	request: ScopeMembershipRequest,
	group: Omit<GroupRequest, "newRequest" | "authority"> & { groupId: string },
): Promise<Record<string, unknown> | null> {
	const url = `${group.baseUrl}${path}?group_id=${encodeURIComponent(group.groupId)}`;
	const answer = await askCoordinator(db, url, request, group);
	const reason = answer.payload?.error;
	if (
		answer.status === 403 &&
		typeof reason === "string" &&
		REASONS.has(reason) &&
		canProveAccess(group.baseUrl) &&
		namesRequest(answer, { groupId: group.groupId, nonce: request.nonce })
	)
		throw new DeviceRefusedError(reason, answer.signer);
	return requireSuccess(answer);
}

/** Whether the settings, the device and its key are still those of the request. */
function isStillCurrent(db: Database, group: GroupRequest, signer: RequestSigner): boolean {
	const now = currentSigner(db, group.keysDir);
	return (
		namesGroup(readCoordinatorSyncConfig(), group.authority) &&
		now?.deviceId === signer.deviceId &&
		now.keyId === signer.keyId
	);
}

function namesGroup(config: CoordinatorSyncConfig, authority: ScopeMembershipCacheAuthority) {
	return (
		coordinatorEnabled(config) &&
		authorityId(config.syncCoordinatorUrl) === authority.coordinatorId &&
		config.syncCoordinatorGroups.some((group) => group.trim() === authority.groupId)
	);
}

/**
 * Stores the refusal. When none is stored and another refresh succeeded since this one was asked,
 * either answer can be the older one, so the group is asked once more. The second answer can only
 * store a refusal.
 */
export async function keepRefusal(
	db: Database,
	group: GroupRequest,
	refused: DeviceRefusedError,
	accessRevision: number,
): Promise<void> {
	if (storeRefusal(db, group, refused, accessRevision) !== "overtaken") return;
	const { groupId } = group.authority;
	const latest = readAccessRevision(db, group.authority);
	const again = await getMemberships(db, "/v1/scopes", group.newRequest(), {
		...group,
		groupId,
	}).catch((error: unknown) => error);
	if (again instanceof DeviceRefusedError) storeRefusal(db, group, again, latest);
}

function storeRefusal(
	db: Database,
	group: GroupRequest,
	{ reason, signer }: DeviceRefusedError,
	accessRevision: number,
): "stored" | "overtaken" | "outdated" {
	const { authority } = group;
	return db
		.transaction(() => {
			if (signer.keyId === null || !isStillCurrent(db, group, signer)) return "outdated";
			const device = { ...authority, deviceId: signer.deviceId, keyId: signer.keyId };
			if (!hasGroupDenial(db, device) && readAccessRevision(db, authority) !== accessRevision)
				return "overtaken";
			const now = new Date().toISOString();
			storeGroupDenial(db, device, { reason, now });
			raiseAccessRevision(db, authority, now);
			// Also when the same refusal was stored: access can have come back and ended in between.
			dropRefreshesUnderWay(db);
			return "stored";
		})
		.immediate();
}

/**
 * Lifts a stored refusal when one view of the group confirms everything that would be shown again.
 * Ask it right after an ordinary refresh of the group was stored. Any other answer changes nothing,
 * and the next stored refresh asks again.
 */
export async function confirmAccess(db: Database, group: GroupRequest): Promise<void> {
	const { authority } = group;
	if (!canProveAccess(group.baseUrl)) return;
	const signer = currentSigner(db, group.keysDir);
	if (!signer?.keyId) return;
	const device = { ...authority, deviceId: signer.deviceId, keyId: signer.keyId };
	if (!hasGroupDenial(db, device)) return;
	const accessRevision = readAccessRevision(db, authority);
	const request = group.newRequest();
	const answer = await askCoordinator(
		db,
		`${group.baseUrl}/v1/group-view?group_id=${encodeURIComponent(authority.groupId)}`,
		request,
		{ ...group, timeoutS: VIEW_TIMEOUT_S },
	);
	if (answer.status !== 200) return;
	if (!namesRequest(answer, { groupId: authority.groupId, nonce: request.nonce })) return;
	const spaces = normalizeGroupView(answer.payload, authority);
	db.transaction(() => {
		if (!isStillCurrent(db, group, answer.signer) || answer.signer.keyId !== device.keyId) return;
		if (readAccessRevision(db, authority) !== accessRevision) return;
		if (!listProvenGrants(db, device).every((grant) => isConfirmed(grant, spaces))) return;
		if (!deleteGroupDenial(db, device)) return;
		// An answer that was asked for earlier could bring back access that the view doesn't have.
		dropRefreshesUnderWay(db);
		recordAccessRestored(db, authority, new Date().toISOString());
	}).immediate();
}

/** Whether the view has the Space and this device's own membership, both as they are stored. */
function isConfirmed(grant: ProvenGrant, spaces: ReadonlyMap<string, GroupViewSpace>): boolean {
	const space = spaces.get(grant.scopeId);
	return (
		space?.membershipEpoch === grant.scopeEpoch &&
		space.memberEpochs.get(grant.deviceId) === grant.memberEpoch
	);
}
