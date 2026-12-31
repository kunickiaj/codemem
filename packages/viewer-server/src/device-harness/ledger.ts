/**
 * What the model test did and what must follow from it. The ledger is written from the actions the
 * test sends and from what it saw devices hold. It never asks the product who may read a memory.
 */
import type { DeepReadonly } from "@anomaly/tear/mbt";
import type { Observation as Observed } from "./harness.js";

export const DEVICES = ["ada", "bix", "cal"] as const;
/** Each Space's members at the start. A revoked membership can't be granted again. */
export const SPACES: Record<string, readonly string[]> = {
	red: DEVICES,
	blue: ["ada", "bix"],
	green: ["bix", "cal"],
};
/** The Space each Project is recorded in at the start. */
export const PROJECTS: Record<string, string> = { alpha: "red", beta: "blue" };
const MAX_MEMORIES = 4;

export type Action =
	| { op: "write"; device: string; title: string; project: string; text: string }
	| { op: "edit"; device: string; title: string; text: string }
	| { op: "forget"; device: string; title: string }
	/** Plants a second copy on a device that received the memory, or removes the copy in a Space. */
	| { op: "duplicate" | "removeDuplicate"; device: string; title: string; space: string }
	| { op: "record"; project: string; space: string }
	| { op: "grant" | "revoke"; space: string; device: string }
	| { op: "remove" | "stop"; device: string }
	/** With `resetsSpace`, it misbehaves until it restarts. The harness says how. */
	| { op: "start"; device: string; resetsSpace?: string }
	| { op: "pass"; device: string; cut?: { peer: string; bytes: number } }
	/** Stops sending a Project to one peer. */
	| { op: "filter"; device: string; peer: string; project: string }
	/** Deletes a device's sync log. */
	| { op: "prune"; device: string }
	/** How the devices reach each other from now on. */
	| { op: "connect"; by: "direct" | "relay" }
	/** Whether the devices reach the coordinator. A change made there meanwhile reaches them later. */
	| { op: "coordinator"; reachable: boolean }
	| { op: "settle" };

/**
 * Where a memory is. "space" means its Project's Space: the author knew that Space and its own
 * membership when it wrote the memory, or was in it when the record last changed. "local" means
 * Local only: the author knew it was outside. Such a memory stays on its device until a record
 * change (ADR 0009). "either" means that the actions sent don't settle it, for example when the
 * author joined the Space after it wrote the memory.
 */
type Filing = "space" | "local" | "either";

interface Memory {
	author: string;
	project: string;
	version: number;
	text: string;
	forgotten: boolean;
	/** Where its author's device keeps it. */
	filing: Filing;
	/** The author's key for it, which deletion records name. */
	key: string;
	/** The devices seen with its deletion: their copy is inactive, or they hold only the record. */
	deletedOn: string[];
	/**
	 * The devices this version must never reach: outside its Space when it was written, and every
	 * device knew that. A grant or record change that lets a device in lifts it for that device.
	 */
	withheldFrom: string[];
	/** The peers that the author no longer sent this Project to when it wrote or forgot this version. */
	filteredFrom: string[];
	/** What each peer that the author stopped sending the Project to held then. Null means nothing. */
	keptBy: Record<string, string | null>;
	/** Whether this version was written or forgotten while no device reached the coordinator. */
	duringOutage: boolean;
	/** The devices that hold a planted second copy, with the text both copies had at that time. */
	twiceOn: Record<string, string | null>;
	/** The devices that held two copies when this version was written or forgotten. */
	changedWhileTwice: string[];
	/** The Space of the copy that each other device was seen with, until the copy is gone. */
	heldIn: Record<string, string>;
	/** The Space that the Project left when a device dropped its copy, while the author's stayed. */
	droppedFrom: Record<string, string>;
}

/** Which Space each Project is in, and who is in each Space. */
interface Directory {
	records: Record<string, string>;
	members: Record<string, string[]>;
}

export interface Ledger {
	memories: Record<string, Memory>;
	/** Each Project's Space. */
	records: Record<string, string>;
	members: Record<string, string[]>;
	/** Every membership the coordinator was ever asked to grant, as `space/device`. */
	granted: string[];
	removed: string[];
	stopped: string[];
	/** The Projects that a device doesn't send to a peer, as `device/peer/project`. */
	filters: string[];
	coordinatorReachable: boolean;
	/** Whether the devices settled without the coordinator and nothing has happened since. */
	settledInOutage: boolean;
	/** What each device read from the coordinator on its last pass. */
	known: Record<string, Directory>;
	/** Whether the devices settled, all of them reach the coordinator, and nothing has happened since. */
	settled: boolean;
	/** Whether the last action was refused. */
	refused: boolean;
}

/** A ledger and an observation as the checks read them. */
export type LedgerView = DeepReadonly<Ledger>;
type Observation = DeepReadonly<Observed>;
type MemoryView = DeepReadonly<Memory>;

const directory = ({ records, members }: Directory): Directory => ({
	records: { ...records },
	members: { ...members },
});

export function newLedger(): Ledger {
	const start = {
		records: { ...PROJECTS },
		members: Object.fromEntries(Object.entries(SPACES).map(([space, ids]) => [space, [...ids]])),
	};
	return {
		memories: {},
		...start,
		granted: Object.entries(SPACES).flatMap(([space, ids]) => ids.map((id) => `${space}/${id}`)),
		removed: [],
		stopped: [],
		filters: [],
		coordinatorReachable: true,
		settledInOutage: false,
		known: Object.fromEntries(DEVICES.map((device) => [device, directory(start)])),
		settled: true,
		refused: false,
	};
}

type Weighted = readonly [Action, number];
/** From no connection at all to the last request of a pass, which moves about 10 KB per peer. */
const CUTS = [0, 1_500, 3_000, 4_500, 6_000, 7_500, 9_000, 10_500];

function memoryActions(ledger: LedgerView, device: string): Weighted[] {
	const actions: Weighted[] = [];
	const count = Object.keys(ledger.memories).length;
	if (count < MAX_MEMORIES)
		for (const project of Object.keys(ledger.records)) {
			const title = `memory ${count + 1}`;
			actions.push([{ op: "write", device, title, project, text: `${title}, version 1` }, 8]);
		}
	for (const [title, memory] of Object.entries(ledger.memories)) {
		if (memory.author !== device || memory.forgotten) continue;
		const text = `${title}, version ${memory.version + 1}`;
		actions.push([{ op: "edit", device, title, text }, 4], [{ op: "forget", device, title }, 4]);
	}
	return actions;
}

function passes(device: string): Weighted[] {
	const cuts = DEVICES.filter((peer) => peer !== device).flatMap((peer) =>
		CUTS.map((bytes): Weighted => [{ op: "pass", device, cut: { peer, bytes } }, 1]),
	);
	return [[{ op: "pass", device }, 24], ...cuts];
}

function membershipActions(ledger: LedgerView, device: string): Weighted[] {
	if (ledger.removed.includes(device)) return [];
	const changes = Object.entries(ledger.members).flatMap(([space, members]): Weighted[] => {
		if (members.includes(device)) return [[{ op: "revoke", space, device }, 2]];
		if (ledger.granted.includes(`${space}/${device}`)) return [];
		return [[{ op: "grant", space, device }, 6]];
	});
	// Two devices must stay, or nothing is left to sync.
	return ledger.removed.length ? changes : [...changes, [{ op: "remove", device }, 1]];
}

export function possibleActions(ledger: LedgerView): Weighted[] {
	const perDevice = DEVICES.flatMap((device): Weighted[] => {
		const membership = membershipActions(ledger, device);
		if (ledger.stopped.includes(device)) return [[{ op: "start", device }, 8], ...membership];
		return [
			...memoryActions(ledger, device),
			...passes(device),
			...membership,
			[{ op: "stop", device }, 2],
		];
	});
	const moves = Object.entries(ledger.records).flatMap(([project, current]) =>
		Object.keys(SPACES)
			.filter((space) => space !== current)
			.map((space): Weighted => [{ op: "record", project, space }, 3]),
	);
	return [...perDevice, ...moves, [{ op: "settle" }, 6]];
}

const inGroup = (ledger: LedgerView) =>
	DEVICES.filter((device) => !ledger.removed.includes(device));

/** The members a device would give a Project's memories to, if it knows the Project's Space. */
function knownMembers(ledger: LedgerView, device: string, project: string) {
	const known = ledger.known[device];
	const space = ledger.records[project] ?? "";
	return known?.records[project] === space ? known.members[space] : undefined;
}

/** The devices outside the Project's Space, when every device in the team knows that they are. */
function outsiders(ledger: LedgerView, project: string): string[] {
	const lists = inGroup(ledger).map((device) => knownMembers(ledger, device, project));
	return DEVICES.filter(
		(device) =>
			!isMember(ledger, device, project) &&
			lists.every((members) => members?.includes(device) === false),
	);
}

const isMember = (ledger: LedgerView, device: string, project: string): boolean =>
	(ledger.members[ledger.records[project] ?? ""] ?? []).includes(device);

/** Applies a change in who may receive a Project's memories. It never adds a withheld device. */
function admitMembers(ledger: Ledger, memory: Memory): void {
	memory.withheldFrom = memory.withheldFrom.filter(
		(device) => !isMember(ledger, device, memory.project),
	);
}

function changeRecord(ledger: Ledger, project: string, space: string): void {
	ledger.records[project] = space;
	for (const memory of Object.values(ledger.memories)) {
		if (memory.project !== project) continue;
		admitMembers(ledger, memory);
		if (isMember(ledger, memory.author, project)) memory.filing = "space";
		else if (memory.filing === "space") memory.filing = "either";
	}
}

function grant(ledger: Ledger, space: string, device: string): void {
	ledger.granted.push(`${space}/${device}`);
	changeMembers(ledger, space, [...(ledger.members[space] ?? []), device]);
	for (const memory of Object.values(ledger.memories)) {
		admitMembers(ledger, memory);
		const joined = memory.author === device && ledger.records[memory.project] === space;
		if (joined && memory.filing === "local") memory.filing = "either";
	}
}

/** Where a new memory goes, which its author's device decides from what it last read. */
function newFiling(ledger: LedgerView, author: string, project: string): Filing {
	const member = isMember(ledger, author, project);
	if (member && knownMembers(ledger, author, project)?.includes(author)) return "space";
	const { records, members } = ledger.known[author] ?? ledger;
	const knewItIsOutside = !members[records[project] ?? ""]?.includes(author);
	return !member && knewItIsOutside ? "local" : "either";
}

function changeMembers(ledger: Ledger, space: string, members: string[]): void {
	ledger.members[space] = members;
}

function revoke(ledger: Ledger, space: string, device: string): void {
	const members = ledger.members[space] ?? [];
	changeMembers(
		ledger,
		space,
		members.filter((member) => member !== device),
	);
}

function removeDevice(ledger: Ledger, device: string): void {
	ledger.removed.push(device);
	for (const [space, members] of Object.entries(ledger.members))
		changeMembers(
			ledger,
			space,
			members.filter((member) => member !== device),
		);
}

const filteredPeers = (ledger: LedgerView, device: string, project: string): string[] =>
	DEVICES.filter((peer) => ledger.filters.includes(`${device}/${peer}/${project}`));

function writeVersion(ledger: Ledger, action: Extract<Action, { op: "write" | "edit" }>): void {
	const { title, text, device } = action;
	const before = ledger.memories[title];
	const project = action.op === "write" ? action.project : (before?.project ?? "");
	ledger.memories[title] = {
		author: device,
		project,
		version: (before?.version ?? 0) + 1,
		text,
		forgotten: false,
		filing: before?.filing ?? newFiling(ledger, device, project),
		key: before?.key ?? "",
		deletedOn: [],
		withheldFrom: outsiders(ledger, project).filter((outsider) => outsider !== device),
		filteredFrom: filteredPeers(ledger, device, project),
		keptBy: before?.keptBy ?? {},
		duringOutage: !ledger.coordinatorReachable,
		twiceOn: before?.twiceOn ?? {},
		changedWhileTwice: Object.keys(before?.twiceOn ?? {}),
		heldIn: {},
		droppedFrom: {},
	};
}

function forgetMemory(ledger: Ledger, { title, device }: { title: string; device: string }): void {
	const memory = ledger.memories[title];
	if (!memory) return;
	memory.forgotten = true;
	memory.changedWhileTwice = Object.keys(memory.twiceOn);
	memory.filteredFrom = filteredPeers(ledger, device, memory.project);
	memory.duringOutage = !ledger.coordinatorReachable;
}

/** What these devices read from the coordinator in a pass, unless they can't reach it. */
function readDirectory(ledger: Ledger, devices: readonly string[]): void {
	if (!ledger.coordinatorReachable) return;
	for (const device of devices) ledger.known[device] = directory(ledger);
}

/** Records an action once it happened. */
export function record(ledger: Ledger, action: Action): void {
	ledger.settled = action.op === "settle" && ledger.coordinatorReachable;
	ledger.settledInOutage = action.op === "settle" && !ledger.coordinatorReachable;
	switch (action.op) {
		case "write":
		case "edit":
			writeVersion(ledger, action);
			return;
		case "forget":
			forgetMemory(ledger, action);
			return;
		case "duplicate": {
			const memory = ledger.memories[action.title];
			if (memory) memory.twiceOn[action.device] = null;
			return;
		}
		case "removeDuplicate":
			delete ledger.memories[action.title]?.twiceOn[action.device];
			return;
		case "record":
			changeRecord(ledger, action.project, action.space);
			return;
		case "grant":
			grant(ledger, action.space, action.device);
			return;
		case "revoke":
			revoke(ledger, action.space, action.device);
			return;
		case "remove":
			removeDevice(ledger, action.device);
			return;
		case "stop":
			ledger.stopped.push(action.device);
			return;
		case "start":
			ledger.stopped = ledger.stopped.filter((device) => device !== action.device);
			return;
		case "pass":
			readDirectory(ledger, [action.device]);
			return;
		case "filter":
			ledger.filters.push(`${action.device}/${action.peer}/${action.project}`);
			return;
		case "coordinator":
			ledger.coordinatorReachable = action.reachable;
			return;
		case "settle":
			ledger.stopped = [];
			readDirectory(ledger, DEVICES);
	}
}

/** Every live copy a device holds of a memory. More than one is a break unless the test planted it. */
function liveCopies({ devices }: Observation, device: string, title: string) {
	const seen = devices[device];
	const first = seen?.memories[title];
	return [...(first ? [first] : []), ...(seen?.extraCopies[title] ?? [])].filter(
		({ live }) => live,
	);
}

/** Notes what a device held when its second copy was planted. */
function notePlanted(memory: Memory, title: string, seen: Observation): void {
	for (const device of Object.keys(memory.twiceOn))
		memory.twiceOn[device] ??= liveCopies(seen, device, title)[0]?.text ?? null;
}

/** Notes what a peer held when the author stopped sending the Project to it. */
function noteFiltered(ledger: Ledger, title: string, seen: Observation): void {
	const memory = ledger.memories[title];
	if (!memory) return;
	for (const peer of filteredPeers(ledger, memory.author, memory.project))
		if (!(peer in memory.keptBy))
			memory.keptBy[peer] = liveCopies(seen, peer, title)[0]?.text ?? null;
}

/**
 * Notes which devices dropped a copy that the author's device kept in the same Space, while the
 * Project was recorded in another one. A copy that is gone for any other reason isn't noted.
 */
function noteDropped(ledger: Ledger, title: string, seen: Observation): void {
	const memory = ledger.memories[title];
	if (!memory) return;
	const kept = liveCopies(seen, memory.author, title)[0]?.space;
	for (const device of Object.keys(seen.devices)) {
		if (device === memory.author) continue;
		const space = liveCopies(seen, device, title)[0]?.space;
		const left = memory.heldIn[device];
		if (space) {
			memory.heldIn[device] = space;
			delete memory.droppedFrom[device];
		} else if (left) {
			if (left !== ledger.records[memory.project]) memory.droppedFrom[device] = left;
			delete memory.heldIn[device];
		}
	}
	// Once the author's device moves its copy, it sends the memory again.
	for (const [device, space] of Object.entries(memory.droppedFrom))
		if (kept && kept !== space) delete memory.droppedFrom[device];
}

/**
 * Notes what later checks compare with: which devices know that a memory was forgotten, which ones
 * dropped a copy, and what a device held when its second copy was planted or it was filtered.
 */
export function noteSeen(ledger: Ledger, seen: Observation): void {
	const { devices } = seen;
	for (const [title, memory] of Object.entries(ledger.memories)) {
		memory.key = devices[memory.author]?.memories[title]?.key ?? memory.key;
		notePlanted(memory, title, seen);
		noteFiltered(ledger, title, seen);
		noteDropped(ledger, title, seen);
		if (!memory.forgotten) continue;
		for (const [device, { memories, deletions }] of Object.entries(devices)) {
			const copy = memories[title];
			const deleted = copy ? !copy.live : deletions.includes(memory.key);
			if (deleted && !memory.deletedOn.includes(device)) memory.deletedOn.push(device);
		}
	}
}

type Check = (ledger: LedgerView, seen: Observation) => string[];
const memoriesOf = (ledger: LedgerView) => Object.entries(ledger.memories);

/** Checked after every step. */
const ALWAYS: Record<string, Check> = {
	"author-keeps-its-memories": (ledger, seen) =>
		memoriesOf(ledger)
			.filter(([, { author, forgotten }]) => !forgotten && seen.devices[author])
			.filter(([title, { author, text }]) => liveCopies(seen, author, title)[0]?.text !== text)
			.map(([title, { author }]) => `${author} lost ${title}`),
	"forgotten-stays-forgotten": (ledger, seen) =>
		memoriesOf(ledger).flatMap(([title, { deletedOn }]) =>
			deletedOn
				.filter((device) => liveCopies(seen, device, title).length > 0)
				.map((device) => `${title} returned on ${device}`),
		),
	"withheld-after-revocation": (ledger, seen) =>
		memoriesOf(ledger).flatMap(([title, { withheldFrom, text }]) =>
			withheldFrom
				.filter((device) => liveCopies(seen, device, title).some((copy) => copy.text === text))
				.map((device) => `${device} received "${text}"`),
		),
	"filtered-project-stays-away": (ledger, seen) =>
		memoriesOf(ledger).flatMap(([title, { filteredFrom, forgotten, text }]) =>
			(forgotten ? [] : filteredFrom)
				.filter((device) => liveCopies(seen, device, title).some((copy) => copy.text === text))
				.map((device) => `${device} received "${text}"`),
		),
	"filtered-peer-keeps-its-copy": (ledger, seen) =>
		memoriesOf(ledger).flatMap(([title, { keptBy, project }]) =>
			Object.entries(keptBy)
				.filter(([device, text]) => text !== null && isMember(ledger, device, project))
				.filter(([device, text]) => liveCopies(seen, device, title)[0]?.text !== text)
				.map(([device]) => `${device} lost or changed ${title}`),
		),
	"local-only-stays-with-its-author": (ledger, seen) =>
		memoriesOf(ledger)
			.filter(([, { filing }]) => filing === "local")
			.flatMap(([title, { author }]) =>
				DEVICES.filter(
					(device) => device !== author && liveCopies(seen, device, title).length > 0,
				).map((device) => `${device} received ${title}`),
			),
	"stored-once": (ledger, seen) =>
		memoriesOf(ledger).flatMap(([title, { twiceOn }]) =>
			DEVICES.filter((device) => !(device in twiceOn))
				.filter((device) => liveCopies(seen, device, title).length > 1)
				.map((device) => `${device} stores ${title} twice`),
		),
	"lists-nothing-it-holds": (_ledger, seen) =>
		Object.entries(seen.devices).flatMap(([device, { memories, extraCopies }]) =>
			Object.entries(memories).flatMap(([title, first]) =>
				[first, ...(extraCopies[title] ?? [])]
					.filter(({ listed }) => listed)
					.map(({ revision }) => `${device} holds ${title} at revision ${revision} and lists it`),
			),
		),
	"unclear-change-alters-no-copy": (ledger, seen) =>
		memoriesOf(ledger).flatMap(([title, { twiceOn }]) =>
			Object.entries(twiceOn)
				.filter(([device, text]) => text !== null && seen.devices[device])
				.filter(([device, text]) => {
					const copies = liveCopies(seen, device, title);
					return copies.length !== 2 || copies.some((copy) => copy.text !== text);
				})
				.map(([device]) => `${device} changed a copy of ${title}`),
		),
	"members-were-granted": (ledger, seen) =>
		[seen.members, ...Object.values(seen.devices).map(({ members }) => members)]
			.flatMap((lists) => Object.entries(lists))
			.flatMap(([space, members]) => members.map((device) => `${space}/${device}`))
			.filter((membership) => !ledger.granted.includes(membership)),
	"coordinator-lists-the-members": (ledger, seen) =>
		Object.keys(SPACES).filter(
			(space) =>
				JSON.stringify([...(ledger.members[space] ?? [])].sort()) !==
				JSON.stringify(seen.members[space]),
		),
};

/** Its Space's members, when the author is one of them and so still sends the memory. */
function readers({ members, records }: LedgerView, memory: MemoryView): readonly string[] {
	const space = members[records[memory.project] ?? ""] ?? [];
	return space.includes(memory.author) ? space : [];
}

/** The team's devices with a live copy of a memory whose Space they are not in, its author aside. */
function copiesOutside(ledger: LedgerView, seen: Observation, title: string, memory: MemoryView) {
	const space = ledger.members[ledger.records[memory.project] ?? ""] ?? [];
	return inGroup(ledger)
		.filter((device) => device !== memory.author && !space.includes(device))
		.flatMap((device) => liveCopies(seen, device, title).map((copy) => ({ device, copy })));
}

/**
 * Whether no device is left to ask for a copy in this Space. After a revocation the author's device
 * asks, unless it was removed. A record change needs nobody to ask: every member reads its notice.
 */
function nobodyAsks(ledger: LedgerView, author: string, device: string, space: string): boolean {
	const revoked =
		ledger.granted.includes(`${space}/${device}`) && !ledger.members[space]?.includes(device);
	return ledger.removed.includes(author) && revoked;
}

/** Whether a device holds the author's latest version, or nothing once that is forgotten. */
function isCurrent(seen: Observation, device: string, title: string, memory: MemoryView): boolean {
	const copies = liveCopies(seen, device, title);
	if (memory.forgotten) return copies.length === 0;
	return (
		copies.length > 0 && copies.every(({ text, readable }) => readable && text === memory.text)
	);
}

/** Checked when the devices have settled. Removal doesn't erase what a device already holds. */
const SETTLED: Record<string, Check> = {
	"only-members-read": (ledger, seen) =>
		memoriesOf(ledger).flatMap(([title, memory]) =>
			copiesOutside(ledger, seen, title, memory)
				.filter(({ copy }) => copy.readable)
				.map(({ device }) => `${device} reads ${title}`),
		),
	"only-members-hold-copies": (ledger, seen) =>
		memoriesOf(ledger).flatMap(([title, memory]) =>
			copiesOutside(ledger, seen, title, memory)
				.filter(({ device, copy }) => !nobodyAsks(ledger, memory.author, device, copy.space))
				.map(({ device }) => `${device} holds ${title}`),
		),
	"members-hold-the-same-version": (ledger, seen) =>
		memoriesOf(ledger).flatMap(([title, memory]) => {
			const members = readers(ledger, memory);
			const others = members.filter((device) => device !== memory.author);
			const shared = others.some((device) => liveCopies(seen, device, title).length > 0);
			if (memory.filing !== "space" && !shared) return [];
			return members
				.filter((device) => !(device in memory.twiceOn) && !memory.filteredFrom.includes(device))
				.filter((device) => !isCurrent(seen, device, title, memory))
				.map((device) => `${device} differs on ${title}`);
		}),
};

/**
 * Checked when the devices have settled without the coordinator, over direct connections. Nobody can
 * confirm the Project records then, so text waits. A deletion needs no record.
 */
const SETTLED_IN_OUTAGE: Record<string, Check> = {
	"text-waits-in-an-outage": (ledger, seen) =>
		memoriesOf(ledger)
			.filter(([, { duringOutage, forgotten }]) => duringOutage && !forgotten)
			.flatMap(([title, { author, text }]) =>
				DEVICES.filter((device) => device !== author)
					.filter((device) => liveCopies(seen, device, title).some((copy) => copy.text === text))
					.map((device) => `${device} received "${text}"`),
			),
	"deletions-arrive-in-an-outage": (ledger, seen) =>
		memoriesOf(ledger)
			.filter(([, { duringOutage, forgotten }]) => duringOutage && forgotten)
			.flatMap(([title, { filteredFrom, twiceOn }]) =>
				DEVICES.filter((device) => !filteredFrom.includes(device) && !(device in twiceOn))
					.filter((device) => liveCopies(seen, device, title).length > 0)
					.map((device) => `${device} still holds ${title}`),
			),
};

/**
 * Filed bugs by Bead: what each makes `members-hold-the-same-version` find once the devices have
 * settled. A run may end in one only when it explains everything that check found.
 */
export const KNOWN_BUGS: Record<string, { name: string; explains: Check }> = {
	"codemem-b0snw.77": {
		name: "change-missed-while-stored-twice",
		explains: (ledger) =>
			memoriesOf(ledger).flatMap(([title, { changedWhileTwice, twiceOn }]) =>
				changedWhileTwice
					.filter((device) => !(device in twiceOn))
					.map((device) => `${device} differs on ${title}`),
			),
	},
	// The devices still run the sync of 0.55. The 0.56 exchange closes it (project-returns.test.ts).
	"codemem-5od6i.4.102": {
		name: "copy-missing-after-its-project-came-back",
		explains: (ledger) =>
			memoriesOf(ledger).flatMap(([title, { droppedFrom, project }]) =>
				Object.entries(droppedFrom)
					.filter(([, space]) => space === ledger.records[project])
					.map(([device]) => `${device} differs on ${title}`),
			),
	},
};

/** The first of these filed bugs that explains every difference between the members, if any does. */
export function knownBugFor(
	issues: readonly string[],
	{ ledger, seen, found }: { ledger: LedgerView; seen: Observation; found: readonly string[] },
): { issue: string; name: string } | null {
	if (!ledger.settled || found.length === 0) return null;
	for (const issue of issues) {
		const bug = KNOWN_BUGS[issue];
		const explained = bug?.explains(ledger, seen) ?? [];
		if (bug && found.every((difference) => explained.includes(difference)))
			return { issue, name: bug.name };
	}
	return null;
}

/** What a state shows, for the report of how much a batch covered. */
export function labels(ledger: LedgerView): string[] {
	const memories = Object.values(ledger.memories);
	const seen: Record<string, boolean> = {
		settled: ledger.settled,
		"correction refused": ledger.refused,
		"settled with a shared memory":
			ledger.settled && memories.some((m) => m.filing === "space" && readers(ledger, m).length > 1),
		"settled with a forgotten memory": ledger.settled && memories.some((m) => m.forgotten),
		"a version withheld from a device": memories.some((m) => m.withheldFrom.length > 0),
		"a Local only memory": memories.some((m) => m.filing === "local"),
		"a memory stored twice": memories.some((m) => Object.keys(m.twiceOn).length > 0),
		"a device removed": ledger.removed.length > 0,
		"settled during a coordinator outage": ledger.settledInOutage,
	};
	return Object.keys(seen).filter((label) => seen[label]);
}

/** Every property with what breaks it, which is nothing when the property holds. */
export function violations(ledger: LedgerView, seen: Observation): Record<string, string[]> {
	const checks = {
		...ALWAYS,
		...(ledger.settled ? SETTLED : {}),
		...(ledger.settledInOutage ? SETTLED_IN_OUTAGE : {}),
	};
	return Object.fromEntries(
		Object.entries(checks).map(([name, check]) => [name, check(ledger, seen)]),
	);
}
