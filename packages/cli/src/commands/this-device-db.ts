import { existsSync } from "node:fs";
import * as p from "@clack/prompts";
import {
	connectForWrite,
	coordinatorDirectGrantAction,
	coordinatorEnableDeviceAction,
	coordinatorEnrollDeviceAction,
	coordinatorEnrollHostedDeviceAction,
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
	/** Set for an action that gives access back, and so runs the check. */
	{ warnsWithoutRecords }: { warnsWithoutRecords: boolean },
	run: (deviceDb: DeviceDb) => Promise<T>,
): Promise<T> {
	// The resolved path can be an older install's store, which holds the records then.
	const path = resolveDbPath();
	// Upgraded first, as the Viewer's is: the check reads tables that an older store doesn't have.
	const db = existsSync(path) ? connectForWrite(path) : null;
	try {
		const result = await run(db);
		if (warnsWithoutRecords && !hasSharingRecords(db) && LOCAL_CHECK.no_records)
			p.log.warn(LOCAL_CHECK.no_records, { output: process.stderr });
		return result;
	} finally {
		db?.close();
	}
}

type Input<Action extends (input: never) => unknown> = Omit<Parameters<Action>[0], "deviceDb">;

export const enableDeviceHere = (input: Input<typeof coordinatorEnableDeviceAction>) =>
	withThisDeviceDb({ warnsWithoutRecords: true }, (deviceDb) =>
		coordinatorEnableDeviceAction({ ...input, deviceDb }),
	);

export const enrollDeviceHere = (input: Input<typeof coordinatorEnrollDeviceAction>) =>
	withThisDeviceDb({ warnsWithoutRecords: true }, (deviceDb) =>
		coordinatorEnrollDeviceAction({ ...input, deviceDb }),
	);

export const enrollHostedDeviceHere = (input: Input<typeof coordinatorEnrollHostedDeviceAction>) =>
	withThisDeviceDb({ warnsWithoutRecords: true }, (deviceDb) =>
		coordinatorEnrollHostedDeviceAction({ ...input, deviceDb }),
	);

export const reviewJoinRequestHere = (input: Input<typeof coordinatorReviewJoinRequestAction>) =>
	withThisDeviceDb({ warnsWithoutRecords: input.approve }, (deviceDb) =>
		coordinatorReviewJoinRequestAction({ ...input, deviceDb }),
	);

export const grantDeviceHere = (input: Input<typeof coordinatorDirectGrantAction>) =>
	withThisDeviceDb({ warnsWithoutRecords: true }, (deviceDb) =>
		coordinatorDirectGrantAction({ ...input, deviceDb }),
	);

export const updateScopeHere = (input: Input<typeof coordinatorUpdateScopeAction>) =>
	withThisDeviceDb({ warnsWithoutRecords: input.status === "active" }, (deviceDb) =>
		coordinatorUpdateScopeAction({ ...input, deviceDb }),
	);
