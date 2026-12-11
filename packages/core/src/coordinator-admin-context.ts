/**
 * Marks work that must not use the coordinator admin secret.
 *
 * The viewer serves some callers it cannot identify, such as any program on the network
 * when it listens beyond this machine. It runs their requests through
 * `runWithoutCoordinatorAdmin`, and the one helper that sends the admin secret refuses
 * while that is in effect. The rule then holds for every route, whichever code decided
 * to make the admin request.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const refused = new AsyncLocalStorage<true>();

/** Thrown in place of sending the coordinator admin secret for a caller that may not use it. */
export class CoordinatorAdminRefusedError extends Error {
	constructor() {
		super("coordinator_admin_refused");
		this.name = "CoordinatorAdminRefusedError";
	}
}

/** Runs `work` so that nothing it starts, now or after an await, sends the admin secret. */
export function runWithoutCoordinatorAdmin<T>(work: () => T): T {
	return refused.run(true, work);
}

/** True inside `runWithoutCoordinatorAdmin`. */
export function coordinatorAdminRefusedHere(): boolean {
	return refused.getStore() === true;
}
