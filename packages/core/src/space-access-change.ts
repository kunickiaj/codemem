/**
 * Who starts and stops receiving memories when they move from one Space to another.
 *
 * Read-only. A device receives a Space when the decision sync uses to exchange that Space
 * with it holds: a current membership backed by the coordinator proof this device retains,
 * bound to the key pinned for a paired device. A membership that is current but has no
 * retained proof yet is pending: sync skips it now and can include it after the next
 * refresh, so it counts toward who gains and never toward who already had access.
 * Per-pairing Project filters are not applied, so a listed device is one that can receive
 * the memories, from this device or from another member.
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
	/** Members of the new Space that are not members of the old one. */
	gaining_devices: SpaceAccessDevice[];
	/** Members of the old Space that are not members of the new one. */
	losing_devices: SpaceAccessDevice[];
	/** True when either Space has a member besides this device. */
	shared_with_others: boolean;
	/**
	 * False when this device can't tell who receives one of the Spaces: it holds no member
	 * list for it, or the local scope can reach devices paired without a coordinator. The
	 * device lists can then be incomplete.
	 */
	members_known: boolean;
}

export interface SpaceAccessChangeInput {
	fromScopeId: string;
	toScopeId: string;
	/** This device, which is left out of both lists. Read from the store when omitted. */
	localDeviceId?: string | null;
	memoryCount?: number | null;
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

export function spaceAccessChange(db: Database, input: SpaceAccessChangeInput): SpaceAccessChange {
	const self = input.localDeviceId ?? localDeviceId(db);
	const from = spaceMembers(db, input.fromScopeId, self);
	const to = spaceMembers(db, input.toScopeId, self);
	const names = deviceNames(db);
	const named = (deviceIds: readonly string[]): SpaceAccessDevice[] =>
		deviceIds.map((deviceId) => ({ device_id: deviceId, name: names.get(deviceId) ?? null }));
	const hadAccess = new Set(from.receiving);
	// A pending member of the new Space can start receiving after the next refresh.
	const canReceiveNew = new Set([...to.receiving, ...to.pending]);
	return {
		from_scope_id: input.fromScopeId,
		to_scope_id: input.toScopeId,
		memory_count: input.memoryCount ?? null,
		gaining_devices: named(
			[...canReceiveNew].filter((deviceId) => !hadAccess.has(deviceId)).sort(),
		),
		losing_devices: named(from.receiving.filter((deviceId) => !canReceiveNew.has(deviceId))),
		shared_with_others: hadAccess.size > 0 || canReceiveNew.size > 0,
		members_known: from.known && to.known,
	};
}

/** The label stored for a Space, or its ID when it has none. */
export function spaceLabel(db: Database, scopeId: string): string {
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

function movedSentence(count: number | null, from: string, to: string): string {
	if (count === null) return `Any memories this device wrote move from ${from} to ${to}.`;
	if (count === 1) return `1 memory this device wrote moves from ${from} to ${to}.`;
	return `${count.toLocaleString("en-US")} memories this device wrote move from ${from} to ${to}.`;
}

function gainSentence(change: SpaceAccessChange): string {
	if (!change.gaining_devices.length) return "";
	const object = change.memory_count === 1 ? "it" : "them";
	return `${deviceList(change.gaining_devices)} will receive ${object}.`;
}

function lossSentence(change: SpaceAccessChange): string {
	const count = change.losing_devices.length;
	if (!count) return "";
	const one = count === 1;
	const object = change.memory_count === 1 ? "it" : "them";
	const verb = one ? "stops" : "stop";
	const place = one ? "that device" : "those devices";
	return `${deviceList(change.losing_devices)} ${verb} receiving ${object}. Copies already on ${place} stay.`;
}

function membershipSentence(change: SpaceAccessChange): string {
	if (!change.members_known) {
		return "This device can't tell who receives one of these Spaces, so other devices can be affected.";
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
		movedSentence(change.memory_count, labels.from, labels.to),
		gainSentence(change),
		lossSentence(change),
		membershipSentence(change),
	]
		.filter(Boolean)
		.join(" ");
}
