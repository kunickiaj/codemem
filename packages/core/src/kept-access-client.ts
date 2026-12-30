import {
	ask,
	count,
	groupPath,
	invalid,
	list,
	object,
	same,
	text,
	textOrNull,
} from "./coordinator-access-edit-client.js";
import type { DirectEntry, KeptAccessView } from "./coordinator-kept-access.js";
import type { AccessAdminTarget } from "./coordinator-signed-admin-request.js";
import type { OwnEntries, SpaceDevice } from "./own-space-entries.js";

/*
 * Tells the coordinator which own entries an admin kept when they removed a person, so that no
 * admin device goes on listing them. It changes nobody's access, and a failure only means that the
 * entry stays on the list.
 */

const ERROR_CODES = ["kept_access_invalid", "kept_access_unavailable"];
const pathOf = (groupId: string) => `${groupPath(groupId)}/kept-access`;

function directEntry(value: unknown): DirectEntry {
	const entry = object(value);
	return {
		scopeId: text(entry.scope_id),
		deviceId: text(entry.device_id),
		keyFingerprint: text(entry.key_fingerprint),
		ownershipBindingId: textOrNull(entry.ownership_binding_id),
		membershipEpoch: count(entry.membership_epoch),
		audienceRevision: count(entry.audience_revision),
	};
}

/** Fails unless the coordinator can answer for the whole group, and every part can be read. */
export function coordinatorReadKeptAccessAction(
	target: AccessAdminTarget,
	groupId: string,
): Promise<KeptAccessView> {
	return ask(target, {
		method: "GET",
		path: pathOf(groupId),
		errorCodes: ERROR_CODES,
		read: (fields) => {
			same(fields.group_id, groupId);
			const removals = list(fields.removals, (value) => {
				const removal = object(value);
				return { identityId: text(removal.identity_id), number: count(removal.number) };
			});
			const entries = list(fields.entries, (value) => ({
				...directEntry(value),
				keptFor: textOrNull(object(value).kept_for),
			}));
			// Only a removed person's entry can be kept, so something is missing here.
			const isRemoved = (identityId: string | null) =>
				removals.some((removal) => removal.identityId === identityId);
			if (entries.some(({ keptFor }) => keptFor !== null && !isRemoved(keptFor))) invalid();
			return { removals, entries };
		},
	});
}

export const spaceDeviceKey = ({ scopeId, deviceId }: SpaceDevice) =>
	JSON.stringify([scopeId, deviceId]);

/** What the coordinator had when the admin reviewed. It checks the admin's answer against it. */
interface ReviewedEntries {
	readonly removal: number;
	readonly entries: readonly DirectEntry[];
}

const bodyOf = (entry: DirectEntry) => ({
	scope_id: entry.scopeId,
	device_id: entry.deviceId,
	key_fingerprint: entry.keyFingerprint,
	ownership_binding_id: entry.ownershipBindingId,
	membership_epoch: entry.membershipEpoch,
	audience_revision: entry.audienceRevision,
});

/**
 * The state that the admin's answers belong to, as text that `rememberKept` takes back. Null when
 * the coordinator can't remember an answer.
 */
export async function reviewForKeeping(
	target: AccessAdminTarget,
	{ groupId, identityId }: { readonly groupId: string; readonly identityId: string },
	{ spaces }: Pick<OwnEntries, "spaces">,
): Promise<string | null> {
	const shown = new Set(
		spaces.flatMap(({ scopeId, devices }) =>
			devices.map(({ deviceId }) => spaceDeviceKey({ scopeId, deviceId })),
		),
	);
	if (shown.size === 0) return null;
	try {
		const view = await coordinatorReadKeptAccessAction(target, groupId);
		return JSON.stringify({
			removal: view.removals.find((row) => row.identityId === identityId)?.number ?? 0,
			entries: view.entries.filter((entry) => shown.has(spaceDeviceKey(entry))).map(bodyOf),
		});
	} catch {
		return null;
	}
}

const spaceDevice = (value: unknown): SpaceDevice => {
	const { scope_id: scopeId, device_id: deviceId } = object(value);
	return { scopeId: text(scopeId), deviceId: text(deviceId) };
};

/** Null for text that isn't a whole review. It came back through a browser. */
function reviewedFrom(review: string | null | undefined): ReviewedEntries | null {
	try {
		const fields = object(JSON.parse(review ?? ""));
		return {
			removal: count(fields.removal),
			entries: list(fields.entries, directEntry),
		};
	} catch {
		return null;
	}
}

/** Those that still give access. All of them when the coordinator can't say. */
async function withAccess(
	target: AccessAdminTarget,
	groupId: string,
	entries: readonly SpaceDevice[],
): Promise<readonly SpaceDevice[]> {
	if (entries.length === 0) return entries;
	try {
		const view = await coordinatorReadKeptAccessAction(target, groupId);
		const giving = new Set(view.entries.map(spaceDeviceKey));
		return entries.filter((entry) => giving.has(spaceDeviceKey(entry)));
	} catch {
		return entries;
	}
}

/**
 * Sends the entries that the admin kept, after the removal is recorded. Returns those that the
 * coordinator didn't store and that every admin device therefore goes on listing.
 */
export async function rememberKept(
	target: AccessAdminTarget,
	input: {
		readonly groupId: string;
		readonly identityId: string;
		/** The `removal_seq` that this admin's removal returned. */
		readonly removalSeq: number;
		readonly review: string | null | undefined;
		readonly kept: readonly SpaceDevice[];
		/** The revision from which this removal saved a Space, when the coordinator confirmed that. */
		readonly savedFrom: ReadonlyMap<string, number>;
	},
): Promise<readonly SpaceDevice[]> {
	const { groupId, identityId, removalSeq, savedFrom, kept } = input;
	const reviewed = reviewedFrom(input.review);
	if (!reviewed || kept.length === 0) return kept;
	const chosen = new Set(kept.map(spaceDeviceKey));
	const entries = reviewed.entries
		.filter((entry) => chosen.has(spaceDeviceKey(entry)))
		.map(({ audienceRevision: revision, ...entry }) => ({
			...entry,
			audienceRevision: savedFrom.get(entry.scopeId) === revision ? revision + 1 : revision,
		}));
	if (entries.length === 0) return withAccess(target, groupId, kept);
	const stored = await ask(target, {
		method: "POST",
		path: pathOf(groupId),
		body: {
			identity_id: identityId,
			reviewed_removal: reviewed.removal,
			removal_seq: removalSeq,
			entries: entries.map(bodyOf),
		},
		write: true,
		errorCodes: ERROR_CODES,
		read: (fields) => {
			same(fields.group_id, groupId);
			return list(fields.stored, (value) => spaceDeviceKey(spaceDevice(value)));
		},
	}).catch((): string[] => []);
	const unstored = kept.filter((entry) => !stored.includes(spaceDeviceKey(entry)));
	return withAccess(target, groupId, unstored);
}
