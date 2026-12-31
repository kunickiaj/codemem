/**
 * What an admin sees before a Project's coordinator record changes (ADR 0009 Decision 2, the ADR
 * 0008 Decision 6 access preview). It compares the members of the Space the Project leaves with
 * those of the Space it enters, counts the memories from this admin device's own store, and says
 * what it cannot count instead of guessing.
 *
 * Evidence: the coordinator's records, Spaces, memberships and device listing, and this device's
 * memories. This device holds the copies of a Space it is a current member of, so it can count the
 * memories in the old Space only when it is in that Space. Memories another device keeps only on
 * itself are never visible here; the preview names those devices instead. The same holds for any
 * other Space this device's memories of the Project already sit in, such as before a first record.
 *
 * The model follows what each device does once the record changes. Each author refiles its own
 * memories (project-space-refile.ts): into the new Space when it is a member there and the memory
 * passes the filing check, back to Local only when the author is not a member or the record is
 * deleted, and otherwise where they are. Every other device drops its copies from a Space the
 * Project leaves (the removal notices) and keeps its own. A disabled or revoked author refiles
 * nothing. So after the change a device sees another author's memory only when it is in the new
 * Space and is a member there, or when the memory stays in a Space no removal notice covers.
 * Each Space's members see a memory only where sync sends it there (`storedMemoryReach`): a
 * private memory reaches no other device outside its author's personal Space.
 *
 * This device can hold copies in a Space that it may no longer read. They still decide who gains or
 * loses access and which Spaces are notified, so that an admin reviews every change. Their number is
 * unknown in the preview, and their authors aren't named.
 */
import {
	type CoordinatorProjectSpaceRecord,
	PROJECT_SPACE_RECORDS_FEATURE,
} from "./coordinator-project-space-store.js";
import { isCurrentScopeMember } from "./coordinator-scope-authorization.js";
import type {
	CoordinatorEnrollment,
	CoordinatorScope,
	CoordinatorScopeMembership,
} from "./coordinator-store-contract.js";
import type { Database } from "./db.js";
import { type CheckedReadContext, withSetAsideCopies } from "./filters.js";
import { canClaimLocalOrigin, hasUnattributedOrigin } from "./local-origin-claim.js";
import { readableMemorySql } from "./local-read-context.js";
import { memoryWrittenHere } from "./memory-copy-provenance.js";
import { memoryFilingCheck, memoryNameSource } from "./project-space-filing.js";
import { isReservedSpaceId } from "./reserved-space-ids.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import { type MemoryReachColumns, storedMemoryReach } from "./sync-replication.js";

export interface ProjectRecordProposal {
	projectName: string;
	/** The Space the Project goes to, or null to delete its record. */
	scopeId: string | null;
	approvedRemotes: string[];
	/**
	 * Other Spaces to notify that the Project left them, beyond those this device's memories sit in,
	 * such as one where only another device's memories are. The old and new Spaces are ignored.
	 */
	extraSourceScopeIds?: string[];
}

export interface ProjectRecordEvidence {
	/** This device's sync id, or null when it has none and cannot tell its own memories. */
	localDeviceId: string | null;
	records: CoordinatorProjectSpaceRecord[];
	/** The revision of the Project's last change, a deletion included, or null when it has none. */
	lastChange: number | null;
	/** Each Space's access revision. Absent or null from a coordinator that gives none. */
	accessRevisions?: ReadonlyMap<string, number> | null;
	scopes: CoordinatorScope[];
	/**
	 * Memberships of the Spaces the change touches: the old and new Spaces, and the coordinator
	 * Spaces this device's memories of the Project sit in (`projectMemorySpaces`).
	 */
	memberships: CoordinatorScopeMembership[];
	/** Spaces among those whose memberships could not be read. Their counts are unknown. */
	unreadableScopeIds?: string[];
	/** Every enrolled device in the group, disabled ones included. */
	devices: CoordinatorEnrollment[];
	now: string;
}

export type AuthorStatus = "online" | "offline" | "retired";

export interface ProjectRecordPreview {
	project_name: string;
	current: { scope_id: string; approved_remotes: string[]; revision: number } | null;
	proposed: { scope_id: string | null; approved_remotes: string[] };
	/**
	 * The other active Spaces this device's memories of the Project sit in. The write names them,
	 * so their members read the change: authors refile and other members drop their copies.
	 */
	source_scope_ids: string[];
	/** The coordinator would answer that nothing changes. */
	unchanged: boolean;
	/** Devices whose access changes. `memories` is null when this device cannot count them. */
	devices: Array<{
		device_id: string;
		name: string | null;
		identity_id: string | null;
		access: "gains" | "loses";
		memories: number | null;
	}>;
	people: Array<{ identity_id: string; access: "gains" | "loses"; devices: string[] }>;
	teams: Array<{ team_id: string; name: string; gains: string[]; loses: string[] }>;
	/** Devices whose memories of the Project follow the record, by how they can refile. */
	authors: Array<{
		device_id: string;
		name: string | null;
		memories: number | null;
		status: AuthorStatus;
	}>;
	offline_authors: { devices: number; memories: number };
	retired_authors: { devices: number; memories: number };
	/** Members of the new Space that may hold memories of the Project only on themselves. */
	uncounted_devices: Array<{ device_id: string; name: string | null }>;
	/** Members of an affected Space whose client ignores records. The coordinator holds the change. */
	older_clients: Array<{ device_id: string; name: string | null; scope_id: string }>;
	/** Why the evidence is incomplete. Any entry holds the change for review. */
	unknown: string[];
	needs_review: boolean;
	/**
	 * Whether the coordinator's evidence says who receives the Project. When false the change is
	 * refused, even once confirmed. Deleting a record only withdraws access, so it is always true.
	 */
	recipients_verified: boolean;
}

interface ProjectMemoryRow extends MemoryReachColumns {
	id: number;
	scope_id: string | null;
	origin_device_id: string | null;
	received: number;
	readable: number;
	memory_project: string | null;
	session_project: string | null;
	git_remote: string | null;
	session_metadata_json: string | null;
}

const projectMemories = (
	readable = "1",
) => `SELECT m.id, (${readable}) AS readable, m.scope_id, m.origin_device_id, m.project AS memory_project,
		m.visibility, m.workspace_id, m.workspace_kind, m.actor_id, m.metadata_json,
		s.project AS session_project, s.git_remote, s.metadata_json AS session_metadata_json,
		(COALESCE(TRIM(s.user), '') = 'sync' OR COALESCE(TRIM(s.tool_version), '') = 'sync_replication')
			AS received
	FROM memory_items m JOIN sessions s ON s.id = m.session_id
	WHERE m.active = 1 AND COALESCE(NULLIF(TRIM(m.project), ''), s.project) = ?`;

/**
 * The Spaces this device's memories of a Project sit in, so the preview can read who sees them
 * there now. The Spaces every device keeps for itself are left out: no other device sees them.
 */
export function projectMemorySpaces(db: Database, projectName: string): string[] {
	const rows = db.prepare(projectMemories()).all(projectName) as ProjectMemoryRow[];
	return [...new Set(memorySpaces(rows))].sort();
}

/** Why the evidence is incomplete when a received memory carries no filing evidence. */
export const FILING_EVIDENCE_MISSING = "filing_evidence_missing";

/**
 * One memory this device holds, with where it is now and where it may be after the change. Two
 * entries in `after` mean the preview cannot tell which: the memory moves or stays.
 */
interface PredictedMemory {
	/** Null for a copy whose origin names no device and that this device did not write. */
	author: string | null;
	before: string;
	after: string[];
	/** Whether the memory leaves where it is, with `null` when the preview cannot tell. */
	moves: boolean | null;
	/** The preview cannot tell whether the memory passes the record's filing check. */
	filingUnknown: boolean;
	/** Whether this device may read it. If not, it is never counted, and its author isn't named. */
	readable: boolean;
	/** Whether sync sends the memory to a Space's members: false for private memories there. */
	reaches(scopeId: string): boolean;
}

function clean(value: string | null | undefined): string | null {
	return value?.trim() || null;
}

/**
 * The device that wrote a stored memory: this device for its own, else the recorded origin. A
 * memory whose origin names no device is this device's only with local evidence, as its refile
 * reads it: one `memory import` brought in has no author the preview can name.
 */
function authorOf(db: Database, row: ProjectMemoryRow, localDeviceId: string | null) {
	const origin = clean(row.origin_device_id);
	if (localDeviceId && !row.received && writtenHere(db, row, origin, localDeviceId))
		return localDeviceId;
	if (!origin || origin === "local") return null;
	return origin;
}

function writtenHere(
	db: Database,
	row: ProjectMemoryRow,
	origin: string | null,
	localDeviceId: string,
): boolean {
	if (origin === localDeviceId) return true;
	if (!hasUnattributedOrigin(origin)) return false;
	return memoryWrittenHere(db, row.id, localDeviceId) || canClaimLocalOrigin(db, row.id);
}

/**
 * Whether the memory passes the proposed record's filing check, or null when this device cannot
 * tell. This device's own memory takes the refile's check, where an older memory without a remote
 * identity stays. A received copy files under a sync session, which keeps neither the author's
 * remote nor its repository identity, so only a recorded chosen or folder name decides it.
 */
function filesInto(row: ProjectMemoryRow, proposal: ProjectRecordProposal, own: boolean) {
	if (!proposal.scopeId) return false;
	const evidence = {
		project: clean(row.session_project) ?? clean(row.memory_project),
		gitRemote: row.git_remote,
		metadataJson: row.session_metadata_json,
		memoryMetadataJson: row.metadata_json,
	};
	if (own) return memoryFilingCheck(proposal, evidence) === "passes";
	const source = memoryNameSource(evidence);
	if (source === "chosen") return true;
	return source === "folder" ? false : null;
}

/**
 * Whether the author reads the change, or null when the preview cannot tell. A device reads the
 * changes of the Spaces it is in: the old Space, the new one, and each source Space.
 */
function readsChange(ctx: ModelContext, author: string): boolean | null {
	if (ctx.oldMembers.has(author) || ctx.newMembers.has(author)) return true;
	const member = ctx.sourceScopeIds.map((scopeId) => memberOf(ctx, scopeId, author));
	if (member.includes(true)) return true;
	return member.includes(null) ? null : false;
}

/**
 * Where the author's refile puts the memory: the refile's own rule, read with the proposal. An
 * author that does not read the change, such as one in none of the Spaces, leaves the memory
 * where it is. One whose memberships are unknown may do either.
 */
function refiledTo(ctx: ModelContext, row: ProjectMemoryRow, author: string, before: string) {
	const reads = readsChange(ctx, author);
	if (reads === false) return { refiled: [before], filingUnknown: false };
	const refiled = refileOutcomes(ctx, row, author, before);
	return {
		refiled: reads ? refiled : [...new Set([before, ...refiled])],
		filingUnknown: refiled.length > 1,
	};
}

/** Where an author that reads the change refiles the memory. Two entries: the check is unknown. */
function refileOutcomes(ctx: ModelContext, row: ProjectMemoryRow, author: string, before: string) {
	const target = ctx.proposal.scopeId;
	if (!target || !ctx.newMembers.has(author)) return [LOCAL_DEFAULT_SCOPE_ID];
	if (before === target) return [target];
	const passes = filesInto(row, ctx.proposal, author === ctx.evidence.localDeviceId);
	if (passes === null) return [target, before];
	return [passes ? target : before];
}

/** Whether every outcome leaves `before`, none does, or the preview cannot tell (null). */
function movesFrom(before: string, outcomes: readonly string[]): boolean | null {
	const leaving = outcomes.filter((scope) => scope !== before).length;
	if (leaving === outcomes.length) return true;
	return leaving === 0 ? false : null;
}

/**
 * A copy with no author the preview can name, such as one a device sent before it had a sync
 * identity. Removal notices still drop it from the Spaces the Project leaves, and its unknown
 * author may refile it into the new Space, so members there may or may not keep it.
 */
function predictAuthorless(ctx: ModelContext, row: ProjectMemoryRow): PredictedMemory {
	const before = clean(row.scope_id) ?? LOCAL_DEFAULT_SCOPE_ID;
	const target = ctx.proposal.scopeId;
	const after = target && target !== before ? [before, target] : [before];
	const reaches = (scopeId: string) => storedMemoryReach(row, scopeId).reachesMembers;
	const readable = row.readable === 1;
	return { author: null, before, after, moves: null, filingUnknown: false, readable, reaches };
}

function predict(ctx: ModelContext, row: ProjectMemoryRow): PredictedMemory {
	const author = authorOf(ctx.db, row, ctx.evidence.localDeviceId);
	if (!author) return predictAuthorless(ctx, row);
	const before = clean(row.scope_id) ?? LOCAL_DEFAULT_SCOPE_ID;
	const { refiled, filingUnknown } = refiledTo(ctx, row, author, before);
	const moves = movesFrom(before, refiled);
	// A retired author never refiles, so its memories stay where they are.
	const retired = authorStatus(ctx, author) === "retired";
	const reaches = (scopeId: string) => storedMemoryReach(row, scopeId).reachesMembers;
	return {
		author,
		before,
		after: retired ? [before] : refiled,
		moves,
		filingUnknown,
		readable: row.readable === 1,
		reaches,
	};
}

interface ModelContext {
	db: Database;
	proposal: ProjectRecordProposal;
	evidence: ProjectRecordEvidence;
	oldScopeId: string | null;
	devices: Map<string, CoordinatorEnrollment>;
	oldMembers: Set<string>;
	newMembers: Set<string>;
	/** The other active Spaces the Project's memories sit in, which the change also notifies. */
	sourceScopeIds: string[];
	/**
	 * The current members of every Space the change touches, or null for a Space whose memberships
	 * could not be read. A Space missing here is not a coordinator Space, and no member is counted.
	 */
	members: Map<string, Set<string> | null>;
}

/** The current members of an active Space, read from the evidence's memberships. */
export function currentMembers(
	evidence: ProjectRecordEvidence,
	scopeId: string | null,
): Set<string> {
	const scope = evidence.scopes.find((item) => item.scope_id === scopeId);
	if (scope?.status !== "active") return new Set();
	return new Set(
		evidence.memberships
			.filter((membership) => isCurrentScopeMember(scope, membership))
			.map((membership) => membership.device_id),
	);
}

function deviceStatus(device: CoordinatorEnrollment | undefined, now: string): AuthorStatus {
	if (device?.enabled !== 1 || device.revoked) return "retired";
	return (device.presence_expires_at ?? "") > now ? "online" : "offline";
}

/**
 * Whether the coordinator sends to this member: it leaves disabled and revoked devices out of a
 * Space's recipients. A member missing from the listing may be one, and is flagged as unknown.
 */
function isRecipient(ctx: ModelContext, deviceId: string): boolean {
	const device = ctx.devices.get(deviceId);
	return !device || (device.enabled === 1 && !device.revoked);
}

function authorStatus(ctx: ModelContext, deviceId: string): AuthorStatus {
	if (deviceId === ctx.evidence.localDeviceId) return "online";
	return deviceStatus(ctx.devices.get(deviceId), ctx.evidence.now);
}

function supportsRecords(device: CoordinatorEnrollment | undefined): boolean {
	const features = device?.presence_capabilities?.sync_features;
	return Array.isArray(features) && features.includes(PROJECT_SPACE_RECORDS_FEATURE);
}

/** Whether a device is a current member of a Space, or null when its memberships are unknown. */
function memberOf(ctx: ModelContext, scopeId: string, deviceId: string): boolean | null {
	const members = ctx.members.get(scopeId);
	if (members === null) return null;
	return members?.has(deviceId) ?? false;
}

/** Whether a device other than the author sees a memory in this Space before the change. */
function seesBefore(ctx: ModelContext, deviceId: string, scopeId: string): boolean | null {
	return memberOf(ctx, scopeId, deviceId);
}

/**
 * After the change, others keep a memory in the new Space, and where it stays in a Space no
 * removal notice covers. The notices of the old Space and each source Space drop the rest.
 */
function seesAfter(ctx: ModelContext, deviceId: string, scopeId: string): boolean | null {
	if (scopeId === ctx.proposal.scopeId) return ctx.newMembers.has(deviceId);
	if (scopeId === ctx.oldScopeId || ctx.sourceScopeIds.includes(scopeId)) return false;
	return memberOf(ctx, scopeId, deviceId);
}

interface Delta {
	count: number;
	unknown: boolean;
}

/** Three-valued logic, where null is a value the preview cannot tell. */
const not = (value: boolean | null) => (value === null ? null : !value);

function and(a: boolean | null, b: boolean | null): boolean | null {
	if (a === false || b === false) return false;
	return a === null || b === null ? null : true;
}

/** Whether any of the viewers sees a memory in a Space, which sync must send it to. */
function anySees(
	memory: PredictedMemory,
	scopeId: string,
	viewers: readonly string[],
	sees: (deviceId: string, scopeId: string) => boolean | null,
): boolean | null {
	if (!memory.reaches(scopeId)) return false;
	const seen = viewers.map((deviceId) => sees(deviceId, scopeId));
	if (seen.includes(true)) return true;
	return seen.includes(null) ? null : false;
}

/**
 * Counts a memory every outcome changes. The delta is unknown when only some outcomes may change it,
 * or when this device may not show the memory.
 */
function tally(
	delta: Delta,
	{ readable }: PredictedMemory,
	changed: readonly (boolean | null)[],
): void {
	if (readable && changed.every((value) => value === true)) delta.count += 1;
	else if (changed.some((value) => value !== false)) delta.unknown = true;
}

/**
 * The memories a set of devices starts and stops seeing, leaving out those its own devices wrote:
 * an author keeps its own memories through every refile and removal.
 */
function accessDelta(ctx: PreviewContext, viewers: readonly string[], own: ReadonlySet<string>) {
	const gains: Delta = { count: 0, unknown: false };
	const loses: Delta = { count: 0, unknown: false };
	// Only a device the coordinator sends to can gain. A disabled or revoked member is not one.
	const recipients = viewers.filter((deviceId) => isRecipient(ctx, deviceId));
	const before = (id: string, scope: string) => seesBefore(ctx, id, scope);
	const after = (id: string, scope: string) => seesAfter(ctx, id, scope);
	for (const memory of ctx.memories) {
		if (memory.author && own.has(memory.author)) continue;
		const was = anySees(memory, memory.before, viewers, before);
		const will = memory.after.map((scope) => anySees(memory, scope, viewers, after));
		const received = memory.after.map((scope) => anySees(memory, scope, recipients, after));
		tally(
			gains,
			memory,
			received.map((sees) => and(not(was), sees)),
		);
		tally(
			loses,
			memory,
			will.map((sees) => and(was, not(sees))),
		);
	}
	return { gains, loses };
}

interface PreviewContext extends ModelContext {
	current: CoordinatorProjectSpaceRecord | undefined;
	canCountOld: boolean;
	/**
	 * The Spaces whose memories this device may not all hold: the old Space, any Space its memories
	 * sit in, and each named source Space, when it is not a member there or their memberships could
	 * not be read.
	 */
	uncounted: string[];
	memories: PredictedMemory[];
	/** Devices whose access may change: the members of every Space the change touches. */
	affected: string[];
}

function readContext(
	db: Database,
	proposal: ProjectRecordProposal,
	evidence: ProjectRecordEvidence,
	reader: CheckedReadContext | undefined,
): PreviewContext {
	const current = evidence.records.find((record) => record.project_name === proposal.projectName);
	const oldScopeId = current?.scope_id ?? null;
	const oldMembers = currentMembers(evidence, oldScopeId);
	const newMembers = currentMembers(evidence, proposal.scopeId);
	const readable = reader && readableMemorySql(withSetAsideCopies(reader), "m");
	const rows = db
		.prepare(projectMemories(readable?.sql))
		.all(...(readable?.params ?? []), proposal.projectName) as ProjectMemoryRow[];
	const extras = proposal.extraSourceScopeIds ?? [];
	const members = spaceMembers(evidence, [
		oldScopeId,
		proposal.scopeId,
		...memorySpaces(rows),
		...extras,
	]);
	const model: ModelContext = {
		db,
		proposal,
		evidence,
		oldScopeId,
		devices: new Map(evidence.devices.map((device) => [device.device_id, device])),
		oldMembers,
		newMembers,
		sourceScopeIds: sourceSpaces(
			evidence,
			[...memorySpaces(rows), ...extras],
			[oldScopeId, proposal.scopeId],
		),
		members,
	};
	const uncounted = uncountedSpaces(model, rows);
	const known = [...members.values()].flatMap((set) => (set ? [...set] : []));
	return {
		...model,
		current,
		canCountOld: oldScopeId === null || !uncounted.includes(oldScopeId),
		uncounted,
		memories: rows.map((row) => predict(model, row)),
		affected: [...new Set(known)].sort(),
	};
}

/** The Spaces the memories sit in, without those every device keeps for itself. */
function memorySpaces(rows: readonly ProjectMemoryRow[]): string[] {
	return rows
		.map((row) => clean(row.scope_id) ?? LOCAL_DEFAULT_SCOPE_ID)
		.filter((scopeId) => !isReservedSpaceId(scopeId));
}

/**
 * The active coordinator Spaces the memories sit in, and those the admin named, other than the old
 * and new Spaces.
 */
function sourceSpaces(
	evidence: ProjectRecordEvidence,
	scopeIds: readonly string[],
	affected: readonly (string | null)[],
): string[] {
	const active = new Set(
		evidence.scopes.filter((scope) => scope.status === "active").map((scope) => scope.scope_id),
	);
	return [...new Set(scopeIds)]
		.filter((scopeId) => active.has(scopeId) && !affected.includes(scopeId))
		.sort();
}

/** The members of each coordinator Space among these, or null where they could not be read. */
function spaceMembers(
	evidence: ProjectRecordEvidence,
	scopeIds: readonly (string | null)[],
): Map<string, Set<string> | null> {
	const unreadable = new Set(evidence.unreadableScopeIds ?? []);
	const listed = new Set(evidence.scopes.map((scope) => scope.scope_id));
	const members = new Map<string, Set<string> | null>();
	for (const scopeId of scopeIds) {
		if (!scopeId || !listed.has(scopeId) || members.has(scopeId)) continue;
		members.set(scopeId, unreadable.has(scopeId) ? null : currentMembers(evidence, scopeId));
	}
	return members;
}

/**
 * This device holds every memory of a Space it is a current member of. The old Space counts
 * whenever the Project has one, and another Space only when this device's memories sit there.
 * The new Space never does: what sits there stays, so its members see the same before and after.
 */
function uncountedSpaces(ctx: ModelContext, rows: readonly ProjectMemoryRow[]): string[] {
	const local = ctx.evidence.localDeviceId;
	const candidates = new Set([ctx.oldScopeId, ...memorySpaces(rows), ...ctx.sourceScopeIds]);
	candidates.delete(ctx.proposal.scopeId);
	return [...candidates]
		.filter(
			(scopeId): scopeId is string =>
				!!scopeId && (scopeId === ctx.oldScopeId || ctx.members.has(scopeId)),
		)
		.filter((scopeId) => !local || memberOf(ctx, scopeId, local) !== true)
		.sort();
}

const nameOf = (ctx: ModelContext, deviceId: string) =>
	clean(ctx.devices.get(deviceId)?.display_name) ?? null;

/** The person the coordinator lists for a device: its enrollment's, else its ownership binding's. */
export function personOf(device: CoordinatorEnrollment | undefined): string | null {
	return device?.identity_id ?? device?.ownership_identity_id ?? null;
}

const identityOf = (ctx: ModelContext, deviceId: string) => personOf(ctx.devices.get(deviceId));

/** What the preview cannot see. Each entry holds the change for review. */
function unknownEvidence(ctx: PreviewContext): string[] {
	const unknown = ctx.canCountOld ? [] : ["old_space_not_counted"];
	for (const scopeId of ctx.uncounted) {
		if (scopeId === ctx.oldScopeId) continue;
		const reason =
			ctx.members.get(scopeId) === null ? "memberships_unreadable" : "space_not_counted";
		unknown.push(`${reason}:${scopeId}`);
	}
	if (!ctx.evidence.localDeviceId) unknown.push("local_device_unknown");
	for (const deviceId of ctx.affected)
		if (!ctx.devices.has(deviceId)) unknown.push(`device_not_listed:${deviceId}`);
	if (ctx.memories.some((memory) => memory.filingUnknown)) unknown.push(FILING_EVIDENCE_MISSING);
	return unknown;
}

/**
 * Evidence without which the preview can't say who receives the Project: a Space whose members
 * could not be read, or a member the coordinator does not list as a device. Every other unknown
 * leaves only a count or a move open, and the preview still lists each device that may start or
 * stop receiving.
 */
const recipientUnknown = (reason: string) =>
	reason.startsWith("memberships_unreadable:") || reason.startsWith("device_not_listed:");

const changes = (delta: Delta) => delta.count > 0 || delta.unknown;

/**
 * Whether memories this device cannot see may change what a device gains or loses. Those of an
 * uncounted Space reach a new member who is not in it, and leave a member of it.
 */
function uncountedReach(ctx: PreviewContext, deviceId: string, access: "gains" | "loses") {
	if (access === "gains" && !(ctx.newMembers.has(deviceId) && isRecipient(ctx, deviceId)))
		return false;
	return ctx.uncounted.some((scopeId) => {
		const member = memberOf(ctx, scopeId, deviceId);
		return access === "gains" ? member !== true : member !== false;
	});
}

/** A count is unknown when this device's memories leave some out. */
function countOf(ctx: PreviewContext, deviceId: string, access: "gains" | "loses", delta: Delta) {
	return delta.unknown || uncountedReach(ctx, deviceId, access) ? null : delta.count;
}

/**
 * A device listed only by its memberships: a new member that may gain an uncounted Space's
 * memories, or a member of one that leaves the Project's Space and may lose them.
 */
function listedByMembership(ctx: PreviewContext, deviceId: string, access: "gains" | "loses") {
	if (access === "loses" && ctx.newMembers.has(deviceId)) return false;
	return uncountedReach(ctx, deviceId, access);
}

/**
 * Devices that start or stop receiving memories of the Project, with how many. The memories this
 * device holds give the known changes. Where memories of an uncounted Space may add to them, the
 * count is unknown, and a member that joins or leaves is listed even with no known change.
 */
function accessChanges(ctx: PreviewContext): ProjectRecordPreview["devices"] {
	const entry = (deviceId: string, access: "gains" | "loses", memories: number | null) => ({
		device_id: deviceId,
		name: nameOf(ctx, deviceId),
		identity_id: identityOf(ctx, deviceId),
		access,
		memories,
	});
	return ctx.affected.flatMap((deviceId) => {
		const delta = accessDelta(ctx, [deviceId], new Set([deviceId]));
		return (["gains", "loses"] as const).flatMap((access) => {
			const listed = changes(delta[access]) || listedByMembership(ctx, deviceId, access);
			return listed ? [entry(deviceId, access, countOf(ctx, deviceId, access, delta[access]))] : [];
		});
	});
}

/** Authors whose memories of the Project follow the record, by how they can refile. */
function authorsOf(ctx: PreviewContext): ProjectRecordPreview["authors"] {
	const byAuthor = new Map<string, Delta>();
	for (const memory of ctx.memories) {
		// A copy with no known author is in the access counts, but no author refiles it.
		if (memory.moves === false || !memory.author || !memory.readable) continue;
		const delta = byAuthor.get(memory.author) ?? { count: 0, unknown: false };
		if (memory.moves) delta.count += 1;
		else delta.unknown = true;
		byAuthor.set(memory.author, delta);
	}
	return [...byAuthor.entries()]
		.map(([deviceId, delta]) => {
			const counted = ctx.uncounted.length === 0 || deviceId === ctx.evidence.localDeviceId;
			return {
				device_id: deviceId,
				name: nameOf(ctx, deviceId),
				memories: counted && !delta.unknown ? delta.count : null,
				status: authorStatus(ctx, deviceId),
			};
		})
		.sort((a, b) => a.device_id.localeCompare(b.device_id));
}

function tallyAuthors(authors: ProjectRecordPreview["authors"], status: AuthorStatus) {
	const matching = authors.filter((author) => author.status === status);
	return {
		devices: matching.length,
		memories: matching.reduce((sum, author) => sum + (author.memories ?? 0), 0),
	};
}

/**
 * Members of a notified Space whose client does not report reading records (Decision 7). A member
 * the coordinator does not list as a device is unknown, not older: its presence isn't in the
 * listing. The coordinator still holds the change if that presence is an older client's.
 */
function olderClients(ctx: PreviewContext): ProjectRecordPreview["older_clients"] {
	const notified = [ctx.oldScopeId, ctx.proposal.scopeId, ...ctx.sourceScopeIds];
	const scopeIds = [...new Set(notified)].filter((scopeId): scopeId is string => scopeId !== null);
	return scopeIds.flatMap((scopeId) =>
		[...currentMembers(ctx.evidence, scopeId)]
			.filter((id) => ctx.devices.has(id) && !supportsRecords(ctx.devices.get(id)))
			.sort()
			.map((deviceId) => ({ device_id: deviceId, name: nameOf(ctx, deviceId), scope_id: scopeId })),
	);
}

/**
 * Members of the new Space that may hold memories of the Project only on themselves, which this
 * device never sees. Only this device's own memories are fully visible here.
 */
function uncountedDevices(
	ctx: PreviewContext,
	unchanged: boolean,
): ProjectRecordPreview["uncounted_devices"] {
	if (ctx.proposal.scopeId === null || unchanged) return [];
	return [...ctx.newMembers]
		.filter((id) => id !== ctx.evidence.localDeviceId)
		.sort()
		.map((id) => ({ device_id: id, name: nameOf(ctx, id) }));
}

function currentPlacement(ctx: PreviewContext): ProjectRecordPreview["current"] {
	if (!ctx.current) return null;
	return {
		scope_id: ctx.current.scope_id,
		approved_remotes: ctx.current.approved_remotes,
		revision: ctx.current.revision,
	};
}

function samePlacement(
	current: CoordinatorProjectSpaceRecord | undefined,
	proposal: ProjectRecordProposal,
): boolean {
	if (!current) return proposal.scopeId === null;
	return (
		current.scope_id === proposal.scopeId &&
		JSON.stringify([...current.approved_remotes].sort()) ===
			JSON.stringify([...new Set(proposal.approvedRemotes)].sort())
	);
}

/**
 * Whether this device's refile would move one of its memories, from Local only or another Space.
 * Devices refile only when a change to the record reaches them, and that change also sends the
 * removal notices for the Spaces the memories leave, so writing the same record again is how an
 * admin files them.
 */
function filesOwnMemories(ctx: PreviewContext): boolean {
	return ctx.memories.some(
		(memory) => memory.author === ctx.evidence.localDeviceId && memory.moves === true,
	);
}

/**
 * Computes the preview. Reads only. Without `reader` it counts every stored memory, so then only
 * decide with it. The recipients and Spaces are the same either way.
 */
export function previewProjectRecordChange(
	db: Database,
	proposal: ProjectRecordProposal,
	evidence: ProjectRecordEvidence,
	reader?: CheckedReadContext,
): ProjectRecordPreview {
	const ctx = readContext(db, proposal, evidence, reader);
	// A Space the admin named still gets its removal notice, even where this device holds copies.
	const notifiesMore = (proposal.extraSourceScopeIds ?? []).some((scopeId) =>
		ctx.sourceScopeIds.includes(scopeId),
	);
	const unchanged = samePlacement(ctx.current, proposal) && !filesOwnMemories(ctx) && !notifiesMore;
	const devices = unchanged ? [] : accessChanges(ctx);
	const people = peopleWhoseAccessChanges(ctx, devices);
	const authors = unchanged ? [] : authorsOf(ctx);
	const unknown = unknownEvidence(ctx);
	return {
		project_name: proposal.projectName,
		current: currentPlacement(ctx),
		proposed: {
			scope_id: proposal.scopeId,
			approved_remotes: [...new Set(proposal.approvedRemotes)].sort(),
		},
		source_scope_ids: ctx.sourceScopeIds,
		unchanged,
		devices,
		people,
		teams: teamsWhoseAccessChanges(db, people),
		authors,
		offline_authors: tallyAuthors(authors, "offline"),
		retired_authors: tallyAuthors(authors, "retired"),
		uncounted_devices: uncountedDevices(ctx, unchanged),
		older_clients: olderClients(ctx),
		unknown,
		needs_review: unknown.length > 0,
		recipients_verified: proposal.scopeId === null || !unknown.some(recipientUnknown),
	};
}

/**
 * A person gains the memories none of their devices saw and one now sees, and loses likewise,
 * leaving out those their own devices wrote. Where an uncounted Space's memories may add to that,
 * a person also gains when a device of theirs joins and none was in that Space, and loses when
 * a device of theirs was in it and none is in the new Space.
 */
function peopleWhoseAccessChanges(
	ctx: PreviewContext,
	changed: ProjectRecordPreview["devices"],
): ProjectRecordPreview["people"] {
	const identities = new Map<string, string[]>();
	for (const deviceId of ctx.affected) {
		const identity = identityOf(ctx, deviceId);
		if (identity) identities.set(identity, [...(identities.get(identity) ?? []), deviceId]);
	}
	const people: ProjectRecordPreview["people"] = [];
	for (const [identity, viewers] of identities) {
		const devicesWith = (access: "gains" | "loses") =>
			changed
				.filter((device) => device.access === access && viewers.includes(device.device_id))
				.map((device) => device.device_id);
		for (const access of ["gains", "loses"] as const) {
			if (!personChanges(ctx, identity, viewers, access)) continue;
			const devices = devicesWith(access);
			if (devices.length > 0) people.push({ identity_id: identity, access, devices });
		}
	}
	return people.sort(
		(a, b) => a.identity_id.localeCompare(b.identity_id) || a.access.localeCompare(b.access),
	);
}

function personChanges(
	ctx: PreviewContext,
	identity: string,
	viewers: readonly string[],
	access: "gains" | "loses",
): boolean {
	const own = new Set(
		ctx.evidence.devices
			.filter((device) => identityOf(ctx, device.device_id) === identity)
			.map((device) => device.device_id),
	);
	if (changes(accessDelta(ctx, viewers, own)[access])) return true;
	return personListedByMembership(ctx, identity, access);
}

/** The membership fallback for a person, as `listedByMembership` is for one device. */
function personListedByMembership(
	ctx: PreviewContext,
	identity: string,
	access: "gains" | "loses",
): boolean {
	const theirs = (members: Set<string> | null | undefined) =>
		members == null ? null : [...members].some((id) => identityOf(ctx, id) === identity);
	if (access === "loses" && theirs(ctx.newMembers)) return false;
	return ctx.uncounted.some((scopeId) => {
		const inSpace = theirs(ctx.members.get(scopeId));
		return access === "gains" ? inSpace !== true : inSpace !== false;
	});
}

function teamsOf(db: Database, identities: readonly string[]) {
	if (identities.length === 0) return [];
	return db
		.prepare(
			`SELECT t.team_id, t.display_name, m.identity_id FROM policy_teams t
			 JOIN policy_team_memberships m ON m.team_id = t.team_id
			 WHERE t.status = 'active' AND m.status = 'active'
				AND m.identity_id IN (SELECT value FROM json_each(?))
			 ORDER BY t.team_id, m.identity_id`,
		)
		.all(JSON.stringify(identities)) as Array<{
		team_id: string;
		display_name: string;
		identity_id: string;
	}>;
}

function teamsWhoseAccessChanges(
	db: Database,
	people: ProjectRecordPreview["people"],
): ProjectRecordPreview["teams"] {
	const teams = new Map<string, ProjectRecordPreview["teams"][number]>();
	const identities = [...new Set(people.map((person) => person.identity_id))];
	for (const row of teamsOf(db, identities)) {
		const team = teams.get(row.team_id) ?? {
			team_id: row.team_id,
			name: row.display_name,
			gains: [],
			loses: [],
		};
		for (const person of people)
			if (person.identity_id === row.identity_id) team[person.access].push(row.identity_id);
		teams.set(row.team_id, team);
	}
	return [...teams.values()];
}
