import { existsSync } from "node:fs";
import * as p from "@clack/prompts";
import {
	connectForWrite,
	coordinatorEnableDeviceAction,
	coordinatorEnrollDeviceAction,
	coordinatorReviewJoinRequestAction,
	coordinatorUpdateScopeAction,
	hasSharingRecords,
	resolveDbPath,
} from "@codemem/core";
import { LOCAL_CHECK } from "./space-access-text.js";

type DeviceDb = ReturnType<typeof connectForWrite> | null;

/**
 * Runs an admin action with this device's database, for its check against this device's sharing
 * records. `--db-path` names the coordinator's database on these commands, so it isn't used here.
 * Says so when there are no records to check against.
 */
async function withThisDeviceDb<T>(
	checks: boolean,
	run: (deviceDb: DeviceDb) => Promise<T>,
): Promise<T> {
	// The resolved path can be an older install's store, which holds the records then.
	const path = resolveDbPath();
	// Upgraded first, as the Viewer's is: the check reads tables that an older store doesn't have.
	const db = existsSync(path) ? connectForWrite(path) : null;
	try {
		const result = await run(db);
		if (checks && !hasSharingRecords(db) && LOCAL_CHECK.no_records)
			p.log.warn(LOCAL_CHECK.no_records, { output: process.stderr });
		return result;
	} finally {
		db?.close();
	}
}

type Input<Action extends (input: never) => unknown> = Omit<Parameters<Action>[0], "deviceDb">;

export const enableDeviceHere = (input: Input<typeof coordinatorEnableDeviceAction>) =>
	withThisDeviceDb(true, (deviceDb) => coordinatorEnableDeviceAction({ ...input, deviceDb }));

export const enrollDeviceHere = (input: Input<typeof coordinatorEnrollDeviceAction>) =>
	withThisDeviceDb(true, (deviceDb) => coordinatorEnrollDeviceAction({ ...input, deviceDb }));

export const reviewJoinRequestHere = (input: Input<typeof coordinatorReviewJoinRequestAction>) =>
	withThisDeviceDb(input.approve, (deviceDb) =>
		coordinatorReviewJoinRequestAction({ ...input, deviceDb }),
	);

export const updateScopeHere = (input: Input<typeof coordinatorUpdateScopeAction>) =>
	withThisDeviceDb(input.status === "active", (deviceDb) =>
		coordinatorUpdateScopeAction({ ...input, deviceDb }),
	);
