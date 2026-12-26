/* Three real devices and the built-in coordinator, driven by generated writes, corrections,
 * deletions, Project moves, membership changes, device removals, restarts and cut connections over
 * the encrypted direct transport. Every sequence ends by letting the devices settle. Run:
 *
 *   pnpm run test:model                       the fixed sequences, then a generated batch
 *   pnpm run test:model:generated --seed 7 --runs 5     a chosen batch
 *   pnpm run test:model:generated --replay tpbt1_...    the token a failure prints
 *
 * What a device should hold is worked out in ledger.ts from the actions sent here, never from the
 * product's own access functions. */
import { KNOWN_BUGS, possibleActions } from "./ledger.js";
import { deviceModel } from "./model.js";

/** Room for the last settle after the generated actions. */
const STEPS = 20;

export default deviceModel({
	id: "devices",
	steps: STEPS,
	knownBugs: Object.keys(KNOWN_BUGS),
	next: (step, ledger) => (step === STEPS ? [[{ op: "settle" }, 1]] : possibleActions(ledger)),
});
