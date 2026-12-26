/* Fixed sequences for the device model, each run once: ones that generated actions rarely reach, and
 * ones that must keep working. Run with `pnpm run test:model:sequences`. */
import type { Action } from "./ledger.js";
import { DELETION_WITHOUT_A_ROW, deviceModel } from "./model.js";

const sequence = (id: string, actions: readonly Action[], reaches?: string) =>
	deviceModel({
		id,
		steps: actions.length,
		next: (step) => [[actions[step - 1] ?? { op: "settle" }, 1]],
		reaches,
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

/** Ada hears of cal's deletion before it ever held the memory. */
export const deletionBeforeTheMemory = sequence(
	"a deletion that arrives before the memory",
	[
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
	],
	DELETION_WITHOUT_A_ROW,
);
