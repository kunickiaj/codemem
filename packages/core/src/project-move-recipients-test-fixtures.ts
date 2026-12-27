/* Synthetic devices for tests of who receives a memory after its Project changes. Each device is a
 * directory with its own store, keys and config, and every capture, send, arrival, import and
 * roster refresh runs the shipped functions. Moves are the exception: the shipped one refuses them, so
 * a `move` step seeds what an earlier version stored. Nothing here says who should receive a memory. */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import {
	applyCoordinatorFreeSnapshot,
	coordinatorFreeEligibility,
	coordinatorFreeOutboundOps,
} from "./coordinator-free-lane.js";
import { seedEarlierProjectMove } from "./earlier-project-move-test-fixtures.js";
import { type ExportPayload, exportMemories, importMemories } from "./export-import.js";
import { confirmedOwnSender } from "./memory-author-test-fixtures.js";
import { memoryWrittenHere } from "./memory-copy-provenance.js";
import { writeMemoryRevision } from "./memory-revision-writes.js";
import { recordPairAcceptance } from "./pair-acceptance.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import { confirmTestProjectSpaces } from "./project-space-test-fixtures.js";
import { runReplicationBackfillSlice } from "./replication-backfill.js";
import { refreshScopeMembershipCache } from "./scope-membership-cache.js";
import {
	cacheMember,
	cacheScope,
	cacheWireSnapshot,
	recordTestLocalIdentity,
} from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { applyBootstrapSnapshot, mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { setPeerProjectFilter } from "./sync-discovery.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import {
	applyPeerReplicationOps,
	backfillReplicationOps,
	filterReplicationOpsForSyncWithStatus,
	getSyncResetState,
	loadCoordinatorFreeSnapshotPage,
	loadMemorySnapshotPageForPeer,
	loadReplicationOpsForPeer,
	setSyncResetState,
} from "./sync-replication.js";
import { parseSyncScopeRequest } from "./sync-scope-protocol.js";
import { testPublicKey } from "./team-recovery-test-fixtures.js";
import { initTestSchema, insertTestPeer, pairedSnapshotSender } from "./test-utils.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";

export type ProjectName = "Alpha" | "Beta";
export const PEERS = ["A", "B", "C", "D", "E"] as const;
export type PeerId = (typeof PEERS)[number];
export type DeviceId = PeerId | "author";

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "group-a";
const SPACE = "team";
const DEVICES: readonly DeviceId[] = ["author", ...PEERS];
const BASELINE_CURSOR = "2026-12-01T00:00:00.000Z|base";
const BOUNDARY = { generation: 1, snapshot_id: "first", baseline_cursor: BASELINE_CURSOR };

/** The Project filters every device holds for each peer, unless its `filters` is "none". */
const FILTERS: Record<PeerId, { include: string[]; exclude: string[] }> = {
	A: { include: ["Alpha"], exclude: [] },
	B: { include: ["Beta"], exclude: [] },
	C: { include: [], exclude: [] },
	D: { include: [], exclude: ["Beta"] },
	E: { include: [], exclude: ["Alpha"] },
};

export interface DeviceSpec {
	id: DeviceId;
	dir: string;
	/** `space`: members of one coordinator Space. `paired`: paired directly, no coordinator. */
	link: "space" | "paired";
	filters?: "none";
}

interface Device extends DeviceSpec {
	store: MemoryStore;
	keysDir: string;
}

/** What a device would hand one peer now, over each route, or why it refuses the peer. */
export type Route = "ops" | "snapshot" | "unchecked";
export interface Offer {
	refused: string | null;
	ops: ReplicationOp[];
	snapshot: SyncMemorySnapshotItem[];
	/** What the Space snapshot builder returns without the request check that precedes it. */
	unchecked: SyncMemorySnapshotItem[];
	cursor: string | null;
}

/** A stored copy, with its two Project labels and whether this store can prove it wrote it. */
export interface Held {
	key: string;
	rev: number;
	body: string;
	memoryLabel: string | null;
	sessionLabel: string | null;
	writtenHere: boolean;
}

export interface Report {
	/** The active memories by title. */
	held: Record<string, Held>;
	offers: Partial<Record<PeerId, Offer>>;
}

interface Roster {
	epoch: number;
	without: readonly PeerId[];
}
export type Step =
	| { do: "capture"; title: string; project: ProjectName }
	| { do: "capture"; title: string; beside: string }
	/** Leaves the store as a Feed move did up to 0.52.0-rc.5. */
	| { do: "move"; title: string; to: ProjectName }
	/** Asks for the move with today's methods, which must refuse with this code or message. */
	| { do: "refused move"; title: string; to: ProjectName; because: string }
	| { do: "edit"; title: string; body: string }
	/** Replaces the whole text through the Viewer's method, with the token of a fresh preview. */
	| { do: "correct"; title: string; body: string }
	/** Tries the same correction, which must be refused for this reason. */
	| { do: "refused correction"; title: string; because: string }
	| ({ do: "roster" } & Roster)
	/** Applies the sender's next ops, as an ordinary pass does. */
	| { do: "pull"; from: DeviceId; ops: ReplicationOp[] }
	/** The person confirms in Devices that this device is theirs too. */
	| { do: "confirm own"; device: DeviceId }
	/** Merges a snapshot, as a pass does to recover a populated Space or to read a paired peer. */
	| { do: "merge"; from: DeviceId; items: SyncMemorySnapshotItem[] }
	/** Deletes the Space's copies and takes the snapshot's. A pass does this to an empty Space only. */
	| { do: "replace"; from: DeviceId; items: SyncMemorySnapshotItem[] }
	| { do: "export" | "import"; file: string }
	/** `slice` is what a sync pass and the maintenance worker run. `full` rereads every memory. */
	| { do: "backfill"; by: "full" | "slice" }
	| { do: "report"; since?: string | null };

type Db = InstanceType<typeof Database>;

const remoteOf = (project: ProjectName) => `example.test/site/${project}`;

/** Opens the device, creating it on first use. The caller points CODEMEM_CONFIG at its config. */
export async function openDevice(spec: DeviceSpec): Promise<Device> {
	const path = join(spec.dir, "mem.sqlite");
	const keysDir = join(spec.dir, "keys");
	if (!existsSync(path)) await createDevice(spec, path, keysDir);
	const runtimeSigningKey = { deviceId: spec.id, publicKey: testPublicKey(spec.id) };
	return { ...spec, keysDir, store: new MemoryStore(path, { keysDir, runtimeSigningKey }) };
}

async function createDevice(spec: DeviceSpec, path: string, keysDir: string): Promise<void> {
	const { id, dir, link } = spec;
	mkdirSync(keysDir, { recursive: true });
	const config =
		link === "space" ? { sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP } : {};
	writeFileSync(join(dir, "config.json"), JSON.stringify(config));
	const db = new Database(path);
	try {
		initTestSchema(db);
		recordTestLocalIdentity(db, id, testPublicKey(id));
		for (const peer of DEVICES.filter((device) => device !== id)) pair(db, peer, spec);
		if (link === "space") await joinSpace(db, keysDir);
	} finally {
		db.close();
	}
}

function pair(db: Db, peer: DeviceId, { link, filters }: DeviceSpec): void {
	const key = testPublicKey(peer);
	const pin = fingerprintPublicKey(key);
	insertTestPeer(db, peer);
	db.prepare(`UPDATE sync_peers SET public_key = ?, pinned_fingerprint = ?,
		explicit_pairing_fingerprint = ? WHERE peer_device_id = ?`).run(
		key,
		pin,
		link === "paired" ? pin : null,
		peer,
	);
	if (link === "paired") recordPairAcceptance(db, peer);
	if (peer !== "author" && filters !== "none") setPeerProjectFilter(db, peer, FILTERS[peer]);
}

async function joinSpace(db: Db, keysDir: string): Promise<void> {
	await refreshRoster(db, keysDir, { epoch: 1, without: [] });
	setSyncResetState(db, BOUNDARY, SPACE);
	const approvedRemotes = [remoteOf("Alpha"), remoteOf("Beta")];
	await confirmTestProjectSpaces(db, {
		coordinatorUrl: COORDINATOR,
		groupId: GROUP,
		records: { Alpha: SPACE, Beta: SPACE },
		approvedRemotes: { Alpha: approvedRemotes, Beta: approvedRemotes },
	});
}

/** Refreshes the roster from a coordinator answer that lists every device but `without`. */
async function refreshRoster(db: Db, keysDir: string, { epoch, without }: Roster): Promise<void> {
	const authority = { coordinator_id: COORDINATOR, group_id: GROUP };
	const scope = cacheScope({ ...authority, scope_id: SPACE, membership_epoch: epoch });
	const listed = DEVICES.filter((device) => device === "author" || !without.includes(device));
	const members = listed.map((device) => cacheMember(scope, device));
	const snapshot = cacheWireSnapshot(scope, members);
	for (const item of snapshot.items) {
		const key = testPublicKey(item.membership.device_id);
		item.enrollment.public_key = key;
		item.enrollment.fingerprint = fingerprintPublicKey(key);
		item.key_id = (await ed25519KeyId(key)) ?? "";
	}
	const result = await refreshScopeMembershipCache(db, {
		coordinatorId: COORDINATOR,
		groupIds: [GROUP],
		keysDir,
		now: new Date(),
		fetchers: {
			async listScopes(_group, { nonce }) {
				return { version: 1, items: [scope], request_nonce: nonce };
			},
			async getScopeSnapshot(_group, _scope, { nonce }) {
				return { ...snapshot, request_nonce: nonce };
			},
		},
	});
	if (result.status !== "refreshed") throw new Error(`Roster refresh: ${JSON.stringify(result)}`);
}

/** Runs the steps in order and returns one report for each `report` step. */
export async function runSteps(device: Device, steps: readonly Step[]): Promise<Report[]> {
	const reports: Report[] = [];
	for (const step of steps) {
		if (step.do === "report") reports.push(report(device, step.since ?? null));
		else await runStep(device, step);
	}
	return reports;
}

async function runStep(device: Device, step: Exclude<Step, { do: "report" }>): Promise<void> {
	const { store, keysDir } = device;
	const file = { dbPath: store.dbPath, keysDir };
	switch (step.do) {
		case "capture":
			return capture(store, step);
		case "move":
			return seedEarlierProjectMove(store.db, find(store.db, step.title).id, step.to);
		case "refused move": {
			const { id } = find(store.db, step.title);
			requireRefusal(store, step, () => store.moveMemoryProject(id, step.to));
			return requireRefusal(store, step, () => store.moveMemoryProjectForUser(id, step.to));
		}
		case "correct":
			return correct(store, step);
		case "refused correction":
			return requireRefusal(store, step, () => correct(store, { ...step, body: "refused" }));
		case "edit": {
			const memoryId = find(store.db, step.title).id;
			writeMemoryRevision(store.db, { memoryId, changes: { body_text: step.body } });
			return;
		}
		case "roster":
			return refreshRoster(store.db, keysDir, step);
		case "confirm own":
			confirmedOwnSender(store, step.device);
			return;
		case "pull":
			return receiveOps(device, step.from, step.ops);
		case "merge":
		case "replace":
			return receiveSnapshot(device, step);
		case "export":
			writeFileSync(step.file, JSON.stringify(exportMemories({ ...file, allProjects: true })));
			return;
		case "import":
			importMemories(JSON.parse(readFileSync(step.file, "utf8")) as ExportPayload, file);
			return;
		case "backfill":
			if (step.by === "full") backfillReplicationOps(store.db);
			else if (!runReplicationBackfillSlice(store.db, { clock: () => 0 }).complete)
				throw new Error("The backfill slice did not finish");
	}
}

function find(db: Db, title: string): { id: number; session_id: number } {
	const rows = db.prepare("SELECT id, session_id FROM memory_items WHERE title = ?").all(title);
	if (rows.length !== 1) throw new Error(`${rows.length} memories titled ${title}`);
	return rows[0] as { id: number; session_id: number };
}

/** The attempt must give the reason, without writing a row even in a rolled back change. */
function requireRefusal(
	{ db }: MemoryStore,
	step: { do: string; because: string },
	attempt: () => unknown,
): void {
	const written = () => db.prepare("SELECT total_changes()").pluck().get();
	const before = written();
	let answer = "allowed";
	try {
		attempt();
	} catch (error) {
		const { code, message } = error as Error & { code?: string };
		answer = code ?? message;
	}
	if (answer !== step.because) throw new Error(`The ${step.do} answered: ${answer}`);
	if (written() !== before) throw new Error(`The ${step.do} wrote before it was refused`);
}

function correct(store: MemoryStore, { title, body }: { title: string; body: string }): void {
	const { id } = find(store.db, title);
	const { audience, history: _, ...reviewed } = store.memoryCorrectionForUser(id);
	const change = { start: 0, end: reviewed.body.length, replacement: body };
	store.memoryCorrectionForUser(id, { ...reviewed, audienceToken: audience?.token, ...change });
}

function capture(store: MemoryStore, step: Extract<Step, { do: "capture" }>): void {
	const session =
		"beside" in step ? find(store.db, step.beside).session_id : startSession(store, step.project);
	store.remember(session, "discovery", step.title, `${step.title} body`, 0.8, [], {
		visibility: "shared",
	});
}

/** A session in a recognized checkout of the Project's repository, recorded without reading one. */
function startSession(store: MemoryStore, project: ProjectName): number {
	const gitRemote = `https://${remoteOf(project)}.git`;
	const id = store.startSession({ project, cwd: "", gitRemote, user: "synthetic" });
	store.db
		.prepare("UPDATE sessions SET metadata_json = json_set(metadata_json, ?, ?) WHERE id = ?")
		.run(`$.${REPOSITORY_IDENTITY_METADATA_KEY}`, gitRemote, id);
	return id;
}

function receiveOps(device: Device, from: DeviceId, ops: ReplicationOp[]): void {
	const { store, id } = device;
	const result = applyPeerReplicationOps(store, ops, id, {
		peerDeviceId: from,
		inboundScopeValidation: {
			peerDeviceId: from,
			enabled: true,
			pinnedFingerprint: fingerprintPublicKey(testPublicKey(from)),
		},
		admittedPairing: readPairingInstanceId(store.db, from),
		loadExpectedPublicKey: store.scopeResolutionDeviceContext().loadExpectedPublicKey,
	});
	if (result.applied !== ops.length) throw new Error(`Arrival refused: ${JSON.stringify(result)}`);
}

function receiveSnapshot(
	{ store, id, link }: Device,
	{ do: how, from, items }: Extract<Step, { do: "merge" | "replace" }>,
): void {
	if (link === "paired") {
		const peerFingerprint = fingerprintPublicKey(testPublicKey(from));
		const context = {
			localDeviceId: id,
			peerDeviceId: from,
			peerFingerprint,
			pairingInstanceId: readPairingInstanceId(store.db, from),
		};
		const result = applyCoordinatorFreeSnapshot(store.db, items, { ...context, snapshotId: "one" });
		if (result.applied !== items.length) throw new Error(`Refused: ${JSON.stringify(result)}`);
		return;
	}
	const boundary = { ...BOUNDARY, scope_id: SPACE, retained_floor_cursor: null };
	const reset = { ...boundary, reset_required: true, reason: "initial_bootstrap" } as const;
	const apply = how === "merge" ? mergeBootstrapSnapshot : applyBootstrapSnapshot;
	const sender = pairedSnapshotSender(store.db, id, from);
	const result = apply(store.db, from, items, reset, undefined, sender);
	if (!result.ok) throw new Error(`Snapshot refused: ${result.error}`);
}

function report(device: Device, since: string | null): Report {
	const { db } = device.store;
	const rows = db
		.prepare(`SELECT memory.id, memory.active, title, memory.import_key AS key, rev,
			body_text AS body, memory.project AS memoryLabel, session.project AS sessionLabel
			FROM memory_items AS memory JOIN sessions AS session ON session.id = memory.session_id`)
		.all() as Array<Omit<Held, "writtenHere"> & { id: number; active: number; title: string }>;
	const keys = new Set(rows.map(({ key }) => key).filter(Boolean));
	if (keys.size !== rows.length) throw new Error("A source key is missing or repeated");
	const held: Report["held"] = {};
	for (const { id, active, title, ...copy } of rows) {
		if (!active) continue;
		if (held[title]) throw new Error(`Two active memories titled ${title}`);
		held[title] = { ...copy, writtenHere: memoryWrittenHere(db, id, device.id) };
	}
	const offers: Report["offers"] = {};
	for (const peer of PEERS.filter((id) => id !== device.id)) {
		const offer = (device.link === "space" ? offerInSpace : offerPaired)(device, peer, since);
		for (const route of ["ops", "snapshot", "unchecked"] as const)
			requireCurrentCopies(`${route} for ${peer}`, offer[route], held);
		offers[peer] = offer;
	}
	return { held, offers };
}

/** Each item must be the copy held now, by key, revision and text, and be offered once. The error
 * leaves out the key, which is random: a replayed failure must read the same. */
function requireCurrentCopies(where: string, items: Offer[Route], held: Report["held"]): void {
	const unoffered = new Map(Object.entries(held));
	for (const { entity_id: key, clock_rev: rev, payload_json } of items) {
		const { title, body_text: body } = JSON.parse(payload_json ?? "{}");
		const copy = unoffered.get(title);
		if (copy?.key !== key || copy.rev !== rev || copy.body !== body)
			throw new Error(`${where}: not the held copy, or a repeat: ${title}, ${rev}, ${body}`);
		unoffered.delete(title);
	}
}

/** Serves the Space as the sync routes do: nothing unless the request check admits the peer. */
function offerInSpace(device: Device, peer: PeerId, since: string | null): Offer {
	const { db } = device.store;
	const { items: unchecked } = loadMemorySnapshotPageForPeer(db, {
		peerDeviceId: peer,
		localDeviceId: device.id,
		scopeId: SPACE,
		...boundaryRequest(device, SPACE),
	});
	const request = parseSyncScopeRequest(SPACE, true, {
		db,
		localDeviceId: device.id,
		peerDeviceId: peer,
		localSigningPublicKey: testPublicKey(device.id),
		authenticatedPeerSigningKey: testPublicKey(peer),
	});
	if (!request.ok)
		return { refused: request.reason, ops: [], snapshot: [], unchecked, cursor: since };
	const page = opsPage(device, since, SPACE);
	const [ops] = filterReplicationOpsForSyncWithStatus(db, page.ops, peer, {
		localDeviceId: device.id,
		supportsReassignScope: true,
	});
	return { refused: null, ops, snapshot: unchecked, unchecked, cursor: page.cursor };
}

function offerPaired(device: Device, peer: PeerId, since: string | null): Offer {
	const { db } = device.store;
	const context = { peerDeviceId: peer, localDeviceId: device.id, keysDir: device.keysDir };
	const lane = coordinatorFreeEligibility(db, { ...context, channelAuthenticated: true });
	if (!lane.eligible) throw new Error(`Pairing with ${peer} is ${lane.reason}`);
	const page = opsPage(device, since);
	const { allowed: ops } = coordinatorFreeOutboundOps(db, page.ops, context);
	const { items: snapshot } = loadCoordinatorFreeSnapshotPage(db, context);
	return { refused: null, ops, snapshot, unchecked: [], cursor: page.cursor };
}

function boundaryRequest(device: Device, scopeId?: string) {
	const boundary = getSyncResetState(device.store.db, scopeId);
	return {
		generation: boundary.generation,
		snapshotId: boundary.snapshot_id,
		baselineCursor: boundary.baseline_cursor,
		limit: 50,
	};
}

function opsPage(device: Device, since: string | null, scopeId?: string) {
	const page = loadReplicationOpsForPeer(device.store.db, {
		...boundaryRequest(device, scopeId),
		...(scopeId ? { scopeId } : { coordinatorFreeLane: true }),
		deviceId: device.id,
		since,
	});
	if (page.reset_required) throw new Error("The fixture's sync boundary was reset");
	return { ops: page.ops, cursor: page.nextCursor ?? since };
}
