import { createHash } from "node:crypto";
import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import { readManagedCurrentScope } from "./coordinator-managed-current-scope.js";
import type {
	ManagedTransferAuthorityDeps,
	ManagedTransferAuthoritySnapshot,
} from "./coordinator-managed-transfer-permission.js";
import { MANAGED_TRANSFER_WINDOW_PRESENT_SQL } from "./coordinator-managed-transfer-window-schema.js";
import {
	type ManagedTransferContext,
	managedTransferRequestBody,
} from "./managed-transfer-permission-contract.js";

type ReadBatch = NonNullable<AuthLinkBackend["readBatch"]>;
type WindowRow = {
	context_json: string;
	decision: string;
	sender_key: string;
	receiver_key: string;
	sender_name: string | null;
	receiver_name: string | null;
	sender_created: string;
	receiver_created: string;
};
type ReadOptions = { checkTemporaryTriggers?: true };

/** Both independently signed roles refer to the same committed window record. */
export function managedTransferWindowRecord(context: ManagedTransferContext) {
	const json = managedTransferRequestBody(context, "sender");
	return { json, digest: createHash("sha256").update(json).digest("hex") };
}

function readWindow(context: ManagedTransferContext, digest: string): AuthLinkStatement {
	return {
		sql: `SELECT w.context_json, w.decision, s.public_key AS sender_key, r.public_key AS receiver_key,
		 s.display_name AS sender_name, r.display_name AS receiver_name,
		 s.created_at AS sender_created, r.created_at AS receiver_created
		 FROM main.coordinator_managed_transfer_windows w
		 JOIN main.enrolled_devices s ON s.group_id = w.group_id AND s.device_id = ?
		 JOIN main.enrolled_devices r ON r.group_id = w.group_id AND r.device_id = ?
		 WHERE w.scope_id = ? AND w.coordinator_id = ? AND w.group_id = ? AND w.context_digest = ?`,
		values: [
			context.sender.deviceId,
			context.receiver.deviceId,
			context.scopeId,
			context.coordinatorId,
			context.groupId,
			digest,
		],
	};
}

function boundEnrollment(
	groupId: string,
	pin: ManagedTransferContext["sender"],
	row: WindowRow,
	role: "sender" | "receiver",
): ManagedTransferAuthoritySnapshot["senderEnrollment"] {
	return {
		group_id: groupId,
		device_id: pin.deviceId,
		identity_id: pin.identityId,
		fingerprint: pin.fingerprint,
		public_key: row[`${role}_key`],
		display_name: row[`${role}_name`],
		created_at: row[`${role}_created`],
		enabled: 1,
	};
}

export function windowReadiness(options: ReadOptions): string {
	if (!options.checkTemporaryTriggers) return MANAGED_TRANSFER_WINDOW_PRESENT_SQL;
	return `SELECT present AND NOT EXISTS (SELECT 1 FROM temp.sqlite_schema WHERE type = 'trigger'
	 AND tbl_name = 'coordinator_managed_transfer_windows') AS present FROM (${MANAGED_TRANSFER_WINDOW_PRESENT_SQL})`;
}

/** Read only. A permission request never creates a window or supplies its decision. */
export function committedManagedTransferAuthority(
	readBatch: ReadBatch,
	options: ReadOptions = {},
): ManagedTransferAuthorityDeps["readCurrent"] {
	const readiness = { sql: windowReadiness(options), values: [] };
	return async (_store, request) => {
		const { coordinatorId, scopeId, groupId, sender, receiver } = request;
		const record = managedTransferWindowRecord(request);
		let row: WindowRow | undefined;
		const pair = await readManagedCurrentScope(
			async <T>(statements: AuthLinkStatement[]) => {
				const result = await readBatch<T>([
					...statements,
					readiness,
					readWindow(request, record.digest),
				]);
				if (result.length !== statements.length + 2) return [];
				const [ready, windows] = result.slice(-2) as unknown as [
					{ present: number }[],
					WindowRow[],
				];
				if (ready.length === 1 && ready[0]?.present === 1 && windows.length === 1) row = windows[0];
				return result.slice(0, statements.length);
			},
			{
				coordinatorId,
				scopeId,
				groupId,
				senderDeviceId: sender.deviceId,
				receiverDeviceId: receiver.deviceId,
			},
			options,
		);
		if (pair.kind !== "current" || !row || (row.decision !== "allow" && row.decision !== "deny"))
			return null;
		const context = {
			...request,
			...pair.scope,
			sender: pair.sender,
			receiver: pair.receiver,
			authorityRevision: pair.authorityRevision,
			membershipEpoch: pair.membershipEpoch,
		};
		if (
			record.json !== row.context_json ||
			managedTransferWindowRecord(context).json !== row.context_json
		)
			return null;
		return {
			context,
			decision: row.decision,
			senderEnrollment: boundEnrollment(groupId, pair.sender, row, "sender"),
			receiverEnrollment: boundEnrollment(groupId, pair.receiver, row, "receiver"),
		};
	};
}
