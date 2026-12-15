import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import { readManagedCurrentScope } from "./coordinator-managed-current-scope.js";
import type {
	ManagedTransferContext,
	ManagedTransferDevicePin,
} from "./managed-transfer-permission-contract.js";

type Row = Record<string, unknown>;
export type ManagedAuthorityReadOptions = { checkTemporaryTriggers?: true };

function samePin(a: ManagedTransferDevicePin, b: ManagedTransferDevicePin): boolean {
	return (
		a.deviceId === b.deviceId &&
		a.identityId === b.identityId &&
		a.bindingId === b.bindingId &&
		a.keyId === b.keyId &&
		a.fingerprint === b.fingerprint
	);
}

function stableReadCheck(statement: AuthLinkStatement, rows: Row[]): AuthLinkStatement | null {
	if (!rows.length) return { sql: `NOT EXISTS (${statement.sql})`, values: statement.values };
	const keys = Object.keys(rows[0] ?? {});
	if (!keys.length || keys.some((key) => !/^[a-z_][a-z_0-9]*$/u.test(key))) return null;
	const values = keys.map((key) => `observed.${key}`).join(", ");
	const expected = rows.map((row) => keys.map((key) => row[key]));
	return {
		sql: `(WITH observed AS (${statement.sql})
			SELECT (SELECT count(*) FROM observed) = ?
			AND NOT EXISTS (SELECT 1 FROM json_each(?) AS wanted
				WHERE NOT EXISTS (SELECT 1 FROM observed
					WHERE json_array(${values}) COLLATE BINARY = json(wanted.value))))`,
		values: [...statement.values, rows.length, JSON.stringify(expected)],
	};
}

/** Compare the same records in the acquiring write that the current-state reader verified. */
export async function captureManagedAuthorityChecks(
	readBatch: AuthLinkBackend["readBatch"],
	context: ManagedTransferContext,
	options: ManagedAuthorityReadOptions,
): Promise<AuthLinkStatement[] | null> {
	if (!readBatch) return null;
	const checks: AuthLinkStatement[] = [];
	const pair = await readManagedCurrentScope(
		async <T>(statements: AuthLinkStatement[]) => {
			const rows = await readBatch<T>(statements);
			for (const [index, statement] of statements.entries()) {
				const observed = rows[index] as Row[] | undefined;
				const check = observed && stableReadCheck(statement, observed);
				if (!check) return [];
				checks.push(check);
			}
			return rows;
		},
		{
			coordinatorId: context.coordinatorId,
			groupId: context.groupId,
			scopeId: context.scopeId,
			senderDeviceId: context.sender.deviceId,
			receiverDeviceId: context.receiver.deviceId,
		},
		options,
	);
	if (
		pair.kind !== "current" ||
		pair.authorityRevision !== context.authorityRevision ||
		pair.membershipEpoch !== context.membershipEpoch ||
		!samePin(pair.sender, context.sender) ||
		!samePin(pair.receiver, context.receiver)
	)
		return null;
	return checks;
}
