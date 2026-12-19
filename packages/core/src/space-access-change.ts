/**
 * Who starts and stops receiving memories when they move from one Space to another.
 *
 * Read-only. A device receives a Space when the decision sync uses to exchange that Space
 * with it holds: a current membership backed by the coordinator proof this device retains,
 * bound to the key pinned for a paired device. A membership that is current but has no
 * retained proof yet is pending: sync skips it now and can include it after the next
 * refresh, so it counts toward who gains and never toward who already had access.
 * An outgoing filter rules out this sender only. Other members may forward copies.
 *
 * A private memory filed in a shared Space reaches no other device, so the counts say how
 * many of the memories are private and the device lists apply to the rest.
 */

import { storeHasCoordinatorHistory } from "./coordinator-history.js";
import type { Database } from "./db.js";
import { tableExists } from "./schema-lookups.js";
import {
	getEffectiveCachedScopeAuthorization,
	getPeerCachedScopeAuthorization,
	pinnedKeyBinding,
	scopeAuthorityAllowsPeers,
} from "./scope-membership-cache-read.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import { localSpaceDisplayLabel } from "./space-display-label.js";
import { effectiveSyncProjectFilters, syncProjectAllowedByFilters } from "./sync-replication.js";

export interface SpaceAccessDevice {
	device_id: string;
	/** The name this device has recorded for the peer, or null when it has none. */
	name: string | null;
}

export interface SpaceAccessChange {
	from_scope_id: string;
	to_scope_id: string;
	/** Memories this device wrote that change Space. Null when they were not counted. */
	memory_count: number | null;
	/**
	 * How many of them are private. No other device receives those, in the old Space or
	 * the new one. Null when they were not counted.
	 */
	private_memory_count: number | null;
	/** Devices gaining direct delivery, including pending memberships. */
	gaining_devices: SpaceAccessDevice[];
	/** Devices losing direct delivery. */
	losing_devices: SpaceAccessDevice[];
	/** Peers this device cannot send the Project to in either Space. */
	filtered_devices?: SpaceAccessDevice[];
	/** True when either Space has a member besides this device. */
	shared_with_others: boolean;
	/**
	 * False when this device can't tell who receives one of the Spaces: it holds no member
	 * list for it, or the local scope can reach devices paired without a coordinator. The
	 * device lists can then be incomplete.
	 */
	members_known: boolean;
	/** False when direct delivery alone cannot determine the audience. */
	recipients_known: boolean;
}

export interface SpaceAccessChangeInput {
	/** Null means unassigned. Omitted for mixed or uncounted Projects. */
	projectName?: string | null;
	fromScopeId: string;
	toScopeId: string;
	/** This device, which is left out of both lists. Read from the store when omitted. */
	localDeviceId?: string | null;
	memoryCount?: number | null;
	privateMemoryCount?: number | null;
	/** True when some memory that moves does not go to the members of the Space it is filed in. */
	reachDiffers?: boolean;
}

interface SpaceMembers {
	known: boolean;
	/** Other devices sync exchanges this Space with now. */
	receiving: string[];
	/** Other devices with a current membership that sync can't prove yet. */
	pending: string[];
}

function localDeviceId(db: Database): string | null {
	if (!tableExists(db, "sync_device")) return null;
	const id = db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get();
	return typeof id === "string" && id ? id : null;
}

const UNKNOWN_MEMBERS: SpaceMembers = { known: false, receiving: [], pending: [] };
const NO_OTHER_MEMBERS: SpaceMembers = { known: true, receiving: [], pending: [] };

function spaceAuthority(db: Database, scopeId: string): string | null {
	// The local scope is not always recorded as a row.
	if (scopeId === LOCAL_DEFAULT_SCOPE_ID) return "local";
	if (!tableExists(db, "replication_scopes")) return null;
	const authority = db
		.prepare("SELECT authority_type FROM replication_scopes WHERE scope_id = ?")
		.pluck()
		.get(scopeId);
	return typeof authority === "string" ? authority : null;
}

function hasPairedDevices(db: Database): boolean {
	if (!tableExists(db, "sync_peers")) return false;
	return db.prepare("SELECT 1 FROM sync_peers LIMIT 1").get() !== undefined;
}

/**
 * The local scope stays on this device once the store has used a coordinator. A store that
 * never has can exchange it with devices paired directly, and which of them qualify depends
 * on checks this read does not repeat.
 */
function localScopeMembers(db: Database): SpaceMembers {
	if (storeHasCoordinatorHistory(db)) return NO_OTHER_MEMBERS;
	return hasPairedDevices(db) ? UNKNOWN_MEMBERS : NO_OTHER_MEMBERS;
}

/** The key pinned for a paired device, which its retained proof must match. */
function pinnedBinding(db: Database, deviceId: string) {
	if (!tableExists(db, "sync_peers")) return null;
	const pin = db
		.prepare("SELECT public_key, pinned_fingerprint FROM sync_peers WHERE peer_device_id = ?")
		.get(deviceId) as { public_key: string | null; pinned_fingerprint: string | null } | undefined;
	return pinnedKeyBinding(pin);
}

function membershipState(
	db: Database,
	scopeId: string,
	deviceId: string,
): "receiving" | "pending" | "none" {
	const lookup = { deviceId, scopeId };
	if (!getPeerCachedScopeAuthorization(db, lookup).authorized) return "none";
	const proven = getEffectiveCachedScopeAuthorization(db, {
		...lookup,
		...pinnedBinding(db, deviceId),
	});
	return proven.authorized ? "receiving" : "pending";
}

function spaceMembers(db: Database, scopeId: string, self: string | null): SpaceMembers {
	if (scopeId === LOCAL_DEFAULT_SCOPE_ID) return localScopeMembers(db);
	const authority = spaceAuthority(db, scopeId);
	// A Space this device has no record of could be shared with anyone.
	if (!authority) return UNKNOWN_MEMBERS;
	// Sync never authorizes another device through these, whatever rows they hold.
	if (authority === "local" || !scopeAuthorityAllowsPeers(authority)) return NO_OTHER_MEMBERS;
	if (!tableExists(db, "scope_memberships")) return UNKNOWN_MEMBERS;
	const listed = db
		.prepare(
			`SELECT device_id FROM scope_memberships
			 WHERE scope_id = ? AND status = 'active' AND TRIM(device_id) <> ''
			 ORDER BY device_id`,
		)
		.pluck()
		.all(scopeId) as string[];
	const others = listed.filter((deviceId) => deviceId !== self);
	const states = new Map(
		others.map((deviceId) => [deviceId, membershipState(db, scopeId, deviceId)]),
	);
	const withState = (state: string) => others.filter((deviceId) => states.get(deviceId) === state);
	return {
		known: listed.length > 0,
		receiving: withState("receiving"),
		pending: withState("pending"),
	};
}

function deviceNames(db: Database): Map<string, string> {
	if (!tableExists(db, "sync_peers")) return new Map();
	const rows = db.prepare("SELECT peer_device_id, name FROM sync_peers").all() as Array<{
		peer_device_id: string;
		name: string | null;
	}>;
	return new Map(
		rows.flatMap((row) => (row.name?.trim() ? [[row.peer_device_id, row.name.trim()]] : [])),
	);
}

/**
 * Everything a change tells the person, with device IDs in place of names. A confirmation
 * is bound to this, so it stops being valid when a count or a device list changes.
 */
export function spaceAccessChangeFacts(change: SpaceAccessChange): unknown[] {
	return [
		change.from_scope_id,
		change.to_scope_id,
		change.memory_count,
		change.private_memory_count,
		change.gaining_devices.map((device) => device.device_id),
		change.losing_devices.map((device) => device.device_id),
		change.shared_with_others,
		change.members_known,
		change.recipients_known,
		...(change.filtered_devices ? [change.filtered_devices.map((device) => device.device_id)] : []),
	];
}

/** The private count, never more than the memories that move. Null when not counted. */
function clampedPrivateCount(input: SpaceAccessChangeInput): number | null {
	if (input.memoryCount == null || input.privateMemoryCount == null) return null;
	return Math.max(0, Math.min(input.privateMemoryCount, input.memoryCount));
}

function directRecipients(db: Database, members: SpaceMembers, input: SpaceAccessChangeInput) {
	const peers = [...members.receiving, ...members.pending];
	const filtered: string[] = [];
	let uncertain = false;
	const allowed = (peer: string) => {
		const filters = effectiveSyncProjectFilters(db, peer);
		if (input.projectName === undefined) {
			if (filters.include.length || filters.exclude.length) uncertain = true;
			return true;
		}
		if (syncProjectAllowedByFilters(input.projectName, filters)) return true;
		filtered.push(peer);
		// Even a filtered peer may already hold a copy it can forward.
		if (peers.length > 1) uncertain = true;
		return false;
	};
	const receiving = members.receiving.filter(allowed);
	const pending = members.pending.filter(allowed);
	return { receiving, pending, uncertain, filtered };
}

export function spaceAccessChange(db: Database, input: SpaceAccessChangeInput): SpaceAccessChange {
	const self = input.localDeviceId ?? localDeviceId(db);
	const from = spaceMembers(db, input.fromScopeId, self);
	const to = spaceMembers(db, input.toScopeId, self);
	const names = deviceNames(db);
	const named = (deviceIds: readonly string[]): SpaceAccessDevice[] =>
		deviceIds.map((deviceId) => ({ device_id: deviceId, name: names.get(deviceId) ?? null }));
	const before = directRecipients(db, from, input);
	const after = directRecipients(db, to, input);
	const hadAccess = new Set(before.receiving);
	// A pending member of the new Space can start receiving after the next refresh.
	const canReceiveNew = new Set([...after.receiving, ...after.pending]);
	const onlyPrivate = input.memoryCount != null && input.memoryCount === input.privateMemoryCount;
	const filtered = [...new Set([...before.filtered, ...after.filtered])].sort();
	return {
		from_scope_id: input.fromScopeId,
		to_scope_id: input.toScopeId,
		memory_count: input.memoryCount ?? null,
		private_memory_count: clampedPrivateCount(input),
		gaining_devices: named(
			[...canReceiveNew].filter((deviceId) => !hadAccess.has(deviceId)).sort(),
		),
		losing_devices: named(before.receiving.filter((deviceId) => !canReceiveNew.has(deviceId))),
		...(filtered.length && !onlyPrivate && !input.reachDiffers
			? { filtered_devices: named(filtered) }
			: {}),
		shared_with_others: from.receiving.length + to.receiving.length + to.pending.length > 0,
		members_known: from.known && to.known,
		recipients_known:
			!input.reachDiffers && (onlyPrivate || !(before.uncertain || after.uncertain)),
	};
}

/** The label users see for a Space, or its ID when it has none. */
export function spaceLabel(db: Database, scopeId: string): string {
	if (scopeId === LOCAL_DEFAULT_SCOPE_ID) return localSpaceDisplayLabel();
	if (!tableExists(db, "replication_scopes")) return scopeId;
	const label = db
		.prepare("SELECT label FROM replication_scopes WHERE scope_id = ?")
		.pluck()
		.get(scopeId);
	return typeof label === "string" && label.trim() ? label.trim() : scopeId;
}

const NAMES_SHOWN = 3;

function deviceList(devices: readonly SpaceAccessDevice[]): string {
	const names = devices.map((device) => device.name ?? device.device_id.slice(0, 8));
	if (names.length > NAMES_SHOWN) {
		const shown = names.slice(0, NAMES_SHOWN - 1).join(", ");
		return `${shown} and ${names.length - NAMES_SHOWN + 1} more`;
	}
	if (names.length <= 1) return names.join("");
	return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function count(value: number): string {
	return value.toLocaleString("en-US");
}

function movedSentence(change: SpaceAccessChange, from: string, to: string): string {
	const total = change.memory_count;
	const privateCount = change.private_memory_count ?? 0;
	if (total === null) return `Any memories this device wrote move from ${from} to ${to}.`;
	const where = `from ${from} to ${to}`;
	if (privateCount > 0 && privateCount === total) {
		const what = total === 1 ? "1 private memory" : `${count(total)} private memories`;
		return `${what} this device wrote ${total === 1 ? "moves" : "move"} ${where}.`;
	}
	const moved =
		total === 1
			? `1 memory this device wrote moves ${where}`
			: `${count(total)} memories this device wrote move ${where}`;
	return privateCount > 0 ? `${moved}, ${count(privateCount)} of them private.` : `${moved}.`;
}

/**
 * How to name, as the object of a sentence, the memories the listed devices receive, or
 * null when they receive none because every memory that moves is private.
 */
function receivedObject(change: SpaceAccessChange): string | null {
	const total = change.memory_count;
	// Not counted: some of the memories can be private, and those reach no other device.
	if (total === null) return "the ones that are not private";
	const privateMemories = change.private_memory_count ?? 0;
	const shared = total - privateMemories;
	if (shared === 0) return null;
	if (privateMemories === 0) return total === 1 ? "it" : "them";
	return shared === 1 ? "the 1 shared one" : `the ${count(shared)} shared ones`;
}

function gainSentence(change: SpaceAccessChange): string {
	const object = receivedObject(change);
	if (!change.recipients_known || !change.gaining_devices.length || !object) return "";
	return `${deviceList(change.gaining_devices)} will receive ${object}.`;
}

function lossSentence(change: SpaceAccessChange): string {
	const object = receivedObject(change);
	const devices = change.losing_devices.length;
	if (!change.recipients_known || !devices || !object) return "";
	const one = devices === 1;
	const verb = one ? "stops" : "stop";
	const place = one ? "that device" : "those devices";
	return `${deviceList(change.losing_devices)} ${verb} receiving ${object}. Copies already on ${place} stay.`;
}

function membershipSentence(change: SpaceAccessChange): string {
	if (change.filtered_devices?.length) {
		const direct = `Project filters prevent this device from sending to ${deviceList(change.filtered_devices)}.`;
		if (!change.recipients_known) {
			return `${direct} Review whether another device can forward these memories.`;
		}
		if (!change.members_known) return `${direct} Other devices may also be affected.`;
		return direct;
	}
	if (!change.recipients_known) {
		return "This device can't tell which devices receive these memories.";
	}
	if (!change.members_known) {
		return "This device can't tell who receives one of these Spaces, so other devices can be affected.";
	}
	// Every memory that moves is private, so membership of either Space changes nothing.
	if (receivedObject(change) === null) {
		return change.memory_count === 1
			? "No other device receives it."
			: "No other device receives them.";
	}
	if (change.gaining_devices.length || change.losing_devices.length) return "";
	if (!change.shared_with_others) return "No other device receives either Space.";
	return "The same devices receive both.";
}

/** One sentence per fact: what moves, who gains it, who stops receiving it. */
export function describeSpaceAccessChange(
	change: SpaceAccessChange,
	labels: { from: string; to: string },
): string {
	return [
		movedSentence(change, labels.from, labels.to),
		gainSentence(change),
		lossSentence(change),
		membershipSentence(change),
	]
		.filter(Boolean)
		.join(" ");
}
