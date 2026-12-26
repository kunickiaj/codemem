/* Fixed sequences for the device model, each run once: ones that generated actions rarely reach, and
 * ones that must keep working. Run with `pnpm run test:model:sequences`. */
import type { Action } from "./ledger.js";
import { deviceModel, type ModelOptions } from "./model.js";

type Ending = Pick<ModelOptions, "knownBugs" | "reaches">;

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

/**
 * Bix reads both changes at the start of its own pass, and moves its memory. When its request for
 * the memberships fails, as on a busy machine, it reads only the move and the filed bug follows.
 */
export const moveReadWithRevocation = sequence(
	"a move and a revocation read together",
	[...moveAndRevocation, pass("bix"), settle],
	{ knownBugs: ["codemem-6tyd2"] },
);

/** Cal's memory makes bix read the move before the revocation, and bix leaves its own behind. */
export const moveReadBeforeRevocation = sequence(
	"a move read before a revocation",
	[...moveAndRevocation, pass("cal"), settle],
	{ reaches: "codemem-6tyd2" },
);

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
