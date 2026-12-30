/*
 * The coordinator admin actions that give access back, run with this device's database for its
 * check against this device's sharing records.
 */
import {
	coordinatorDirectGrantAction,
	coordinatorEnableDeviceAction,
	coordinatorReviewJoinRequestAction,
	coordinatorUnarchiveGroupAction,
	coordinatorUpdateScopeAction,
	hasSharingRecords,
} from "@codemem/core";
import type { Context } from "hono";

type StoreSource = () => { db: Parameters<typeof hasSharingRecords>[0] };
type Input<Action extends (input: never) => unknown> = Omit<Parameters<Action>[0], "deviceDb">;

export const enableDeviceHere = (
	getStore: StoreSource,
	input: Input<typeof coordinatorEnableDeviceAction>,
) => coordinatorEnableDeviceAction({ ...input, deviceDb: getStore().db });

interface GrantAnswer {
	membership: unknown;
	groupId: string;
	scopeId: string;
	status: unknown;
}

export const grantDeviceHere = (
	getStore: StoreSource,
	input: Input<typeof coordinatorDirectGrantAction>,
) => coordinatorDirectGrantAction({ ...input, deviceDb: getStore().db });

export const grantAnswer = (
	c: Context,
	getStore: StoreSource,
	{ membership, groupId, scopeId, status }: GrantAnswer,
) =>
	jsonChecked(c, getStore, {
		ok: true,
		membership,
		group_id: groupId,
		scope_id: scopeId,
		status,
	});

export const reviewJoinRequestHere = (
	getStore: StoreSource,
	input: Input<typeof coordinatorReviewJoinRequestAction>,
) => coordinatorReviewJoinRequestAction({ ...input, deviceDb: getStore().db });

export const unarchiveGroupHere = (
	getStore: StoreSource,
	input: Input<typeof coordinatorUnarchiveGroupAction>,
) => coordinatorUnarchiveGroupAction({ ...input, deviceDb: getStore().db });

export const updateScopeHere = (
	getStore: StoreSource,
	input: Input<typeof coordinatorUpdateScopeAction>,
) => coordinatorUpdateScopeAction({ ...input, deviceDb: getStore().db });

/**
 * Answers a finished action, and says when this device had no sharing records to check it against.
 * A Space update is only checked when its request makes the Space active.
 */
export function jsonChecked(
	c: Context,
	getStore: StoreSource,
	answer: Record<string, unknown>,
	request?: Record<string, unknown>,
) {
	const checks = !request || request.status === "active";
	const unchecked = checks && !hasSharingRecords(getStore().db);
	return c.json({ ...answer, ...(unchecked ? { local_check: "no_records" } : {}) });
}
