/* Fixed sequences for the device model, each run once: ones that generated actions rarely reach, and
 * ones that must keep working. Run with `pnpm run test:model:sequences`. */
import type { Action } from "./ledger.js";
import { deviceModel, type ModelOptions } from "./model.js";

type Ending = Pick<ModelOptions, "reaches">;

const sequence = (id: string, actions: readonly Action[], ending: Ending = {}) =>
	deviceModel({
		id,
		steps: actions.length,
		next: (step) => [[actions[step - 1] ?? { op: "settle" }, 1]],
		...ending,
	});

const pass = (device: string): Action => ({ op: "pass", device });
const stop = (device: string): Action => ({ op: "stop", device });
const start = (device: string): Action => ({ op: "start", device });
const settle: Action = { op: "settle" };
const write = (device: string, title = "memory 1"): Action => ({
	op: "write",
	device,
	title,
	project: "alpha",
	text: `${title}, version 1`,
});

/** Bix gives its copy back, and receives nothing written later. */
export const revokedMember = sequence("a revoked member", [
	write("cal"),
	settle,
	{ op: "revoke", space: "red", device: "bix" },
	settle,
	write("cal", "memory 2"),
	settle,
]);

/** No device refiles the memory, and ada, which is not in the new Space, still drops its copy. */
export const removedAuthor = sequence("a Project that moves without its author", [
	write("cal"),
	settle,
	{ op: "remove", device: "cal" },
	{ op: "record", project: "alpha", space: "green" },
	settle,
]);

/** Only ada holds the memory when cal answers its pull with a reset that names the Space. */
export const resetNamesASpace = sequence("a reset that names a Space", [
	stop("cal"),
	stop("bix"),
	write("ada"),
	pass("ada"),
	stop("ada"),
	{ op: "start", device: "cal", resetsSpace: "red" },
	// Cal confirms the Space's members, without which it serves no snapshot.
	pass("cal"),
	start("ada"),
	pass("ada"),
	stop("cal"),
	settle,
]);

/** Ada hears of cal's deletion before it ever held the memory, then syncs with bix, which has it. */
export const deletionBeforeTheMemory = sequence("a deletion that arrives before the memory", [
	{ op: "record", project: "alpha", space: "green" },
	settle,
	stop("bix"),
	{ op: "grant", space: "green", device: "ada" },
	pass("ada"),
	pass("cal"),
	pass("ada"),
	stop("ada"),
	start("bix"),
	write("cal"),
	pass("cal"),
	pass("bix"),
	stop("bix"),
	{ op: "forget", device: "cal", title: "memory 1" },
	start("ada"),
	pass("cal"),
	pass("ada"),
	stop("cal"),
	start("bix"),
	pass("bix"),
	pass("ada"),
	settle,
]);

/** The Project moves to green while bix, which is in green, is removed from red. */
const moveAndRevocation: readonly Action[] = [
	write("cal"),
	write("bix", "memory 2"),
	{ op: "record", project: "alpha", space: "green" },
	{ op: "revoke", space: "red", device: "bix" },
];

/** Bix reads both changes at the start of its own pass, and moves its memory. */
export const moveReadWithRevocation = sequence("a move and a revocation read together", [
	...moveAndRevocation,
	pass("bix"),
	settle,
]);

/** Cal's memory makes bix read the move before its own pass, and bix still moves its memory. */
export const moveReadBeforeRevocation = sequence("a move read before a revocation", [
	...moveAndRevocation,
	pass("cal"),
	settle,
]);

const edit = (version: number): Action => ({
	op: "edit",
	device: "cal",
	title: "memory 1",
	text: `memory 1, version ${version}`,
});
const secondCopy = { device: "bix", title: "memory 1", space: "green" };

/**
 * Bix holds cal's memory in red and in green, and cal may write in both Spaces, so an edit could
 * mean either copy. It alters neither, also after a restart, and cal's other memory still arrives.
 */
const editWhileStoredTwice: readonly Action[] = [
	write("cal"),
	settle,
	{ op: "duplicate", ...secondCopy },
	edit(2),
	write("cal", "memory 2"),
	settle,
	stop("bix"),
	settle,
	{ op: "removeDuplicate", ...secondCopy },
];

/** Once bix holds one copy, the edit it missed should arrive. */
export const missedEdit = sequence(
	"an edit to a memory stored twice",
	[...editWhileStoredTwice, settle],
	{ reaches: "codemem-b0snw.77" },
);

/** The next edit brings bix up to date. */
export const nextEdit = sequence("the next edit after a second copy is gone", [
	...editWhileStoredTwice,
	edit(3),
	settle,
]);

const relay: Action = { op: "connect", by: "relay" };
const prune = (device: string): Action => ({ op: "prune", device });
const coordinator = (reachable: boolean): Action => ({ op: "coordinator", reachable });
const forget: Action = { op: "forget", device: "cal", title: "memory 1" };
const recordIn = (project: string, space: string): Action => ({ op: "record", project, space });

/**
 * Bix drops its copy when alpha leaves red. Ada reads that alpha left and came back in one pass, so
 * its memory never moved and isn't sent again. Cal reads both together too, and keeps its copy.
 */
export const projectReturns = sequence(
	"a Project that comes back while its author is away",
	[
		write("ada"),
		settle,
		stop("ada"),
		recordIn("alpha", "blue"),
		pass("bix"),
		recordIn("alpha", "red"),
		settle,
	],
	{ reaches: "codemem-5od6i.4.102" },
);

/** Runs the actions over direct connections, and again with every direct connection failing. */
const overBoth = (id: string, actions: readonly Action[]) => [
	sequence(id, actions),
	sequence(`${id}, over relay`, [relay, ...actions]),
];

export const lifeOverRelay = sequence("a memory's life over relay", [
	relay,
	write("cal"),
	settle,
	edit(2),
	settle,
	forget,
	settle,
]);

export const revokedMemberOverRelay = sequence("a revoked member, over relay", [
	relay,
	write("cal"),
	settle,
	{ op: "revoke", space: "red", device: "bix" },
	settle,
	write("cal", "memory 2"),
	settle,
]);

/** Ada, which is not in green, drops its copy. */
export const moveOverRelay = sequence("a Project that moves, over relay", [
	relay,
	write("cal"),
	settle,
	recordIn("alpha", "green"),
	settle,
]);

/** The log no longer holds the memory when bix comes back, so bix reads a snapshot. */
export const [prunedMemory, prunedMemoryOverRelay] = overBoth("a memory pruned before it is read", [
	stop("bix"),
	write("cal"),
	pass("cal"),
	prune("cal"),
	settle,
]);

/** Bix still holds the memory, and cal's log no longer says that it is deleted. */
export const [prunedDeletion, prunedDeletionOverRelay] = overBoth(
	"a deletion pruned before it is read",
	[write("cal"), settle, stop("bix"), forget, pass("cal"), prune("cal"), settle],
);

/** Bix keeps the version it has. Neither a new one nor the deletion goes to it, and ada gets both. */
export const [filteredProject, filteredProjectOverRelay] = overBoth(
	"a Project that one peer no longer gets",
	[
		write("cal"),
		settle,
		{ op: "filter", device: "cal", peer: "bix", project: "alpha" },
		edit(2),
		write("cal", "memory 2"),
		settle,
		forget,
		settle,
	],
);

/** Meanwhile the Project moves and ada loses its access. The devices learn both afterwards. */
export const outage = sequence("a coordinator outage", [
	write("cal"),
	settle,
	coordinator(false),
	edit(2),
	settle,
	forget,
	write("cal", "memory 2"),
	recordIn("alpha", "green"),
	{ op: "revoke", space: "red", device: "ada" },
	settle,
	coordinator(true),
	settle,
]);

/** Gamma has no record at first, so its memory stays with cal until it gets one. */
export const [lateRecord, lateRecordOverRelay] = overBoth(
	"a Project recorded after its first memory",
	[
		{ ...write("cal"), project: "gamma" } as Action,
		settle,
		recordIn("gamma", "green"),
		settle,
		{ ...write("cal", "memory 2"), project: "gamma" } as Action,
		settle,
	],
);

export const nextEditOverRelay = sequence("the next edit after a second copy is gone, over relay", [
	relay,
	...editWhileStoredTwice,
	edit(3),
	settle,
]);
