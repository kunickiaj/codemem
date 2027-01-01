import { createHash } from "node:crypto";
import type { Database } from "./db.js";
import type { ReplicationOp } from "./types.js";

/** What tells a change from another one of the same device. */
type Change = Pick<ReplicationOp, "op_id" | "device_id" | "entity_id" | "op_type" | "clock_rev">;

/** The ID, device, memory, type and revision, as the log stores them. */
type StoredChange = [opId: string, ...identity: string[]];

/*
 * A peer can send a field as another type than its column has, and SQLite converts it. So the same
 * change gets the same values here, however its fields were written.
 */
const AS_STORED_SQL = `SELECT CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT),
	typeof(rev) || ' ' || CASE typeof(rev) WHEN 'text' THEN rev ELSE quote(rev) END
	FROM (SELECT CASE WHEN CAST(sent AS NUMERIC) <> sent THEN sent
			WHEN CAST(sent AS INTEGER) = CAST(sent AS NUMERIC) THEN CAST(sent AS INTEGER)
			ELSE CAST(sent AS NUMERIC) END AS rev
		FROM (SELECT ? AS sent))`;

function asStored(db: Database, change: Change): StoredChange {
	const texts = [change.op_id, change.device_id, change.entity_id, change.op_type];
	const revision = change.clock_rev;
	if (texts.every((text) => typeof text === "string") && Number.isSafeInteger(revision))
		return [change.op_id, ...texts.slice(1), `integer ${revision}`];
	return db
		.prepare(AS_STORED_SQL)
		.raw()
		.get(...texts, revision) as StoredChange;
}

/** The ID a change was sent with, and what follows its own ID when that one is taken. */
function idAndSuffix(db: Database, change: Change): { opId: string; suffix: string } {
	const [opId, ...identity] = asStored(db, change);
	return {
		opId,
		suffix: `~${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`,
	};
}

const withoutSuffix = (id: string, suffix: string): string =>
	id.length > suffix.length && id.endsWith(suffix) ? id.slice(0, -suffix.length) : id;

/**
 * The ID a change has in this device's log, and whether it is there. An ID alone doesn't say which
 * change it stands for, because another device can have used it for a change of its own. A logged
 * change is the same one when it is by the same device, for the same memory, and of the same type and
 * revision. Otherwise the later change is logged under the ID followed by `~` and a hash of these
 * four. It is found there also once the first change is pruned.
 *
 * The hash covers only what is sent beside the ID. Nobody else's change gets the same one, so the
 * longer ID is free unless a peer chose it on purpose. The hash is then added once more.
 *
 * A device logs its own changes by the same rule and sends them under the ID they are logged under.
 * So the same change can come from one device under both IDs, and it counts once.
 */
export function loggedOpId(db: Database, change: Change): { id: string; logged: boolean } {
	const { opId, suffix } = idAndSuffix(db, change);
	const isSameChange = db
		.prepare<unknown[], number>(`SELECT
			device_id = ? AND entity_id = ? AND op_type = ? AND clock_rev = ?
			FROM replication_ops WHERE op_id = ?`)
		.pluck();
	const { device_id, entity_id, op_type, clock_rev } = change;
	let free: string | undefined;
	for (let id = withoutSuffix(opId, suffix); ; id += suffix) {
		const same = isSameChange.get(device_id, entity_id, op_type, clock_rev, id);
		if (same) return { id, logged: true };
		if (same !== undefined || id.length < opId.length) continue;
		free ??= id;
		if (id.length > opId.length) return { id: free, logged: false };
	}
}

/** This change in the log, when its revision isn't known yet. */
export function loggedRevision(
	db: Database,
	change: Omit<Change, "clock_rev">,
): { id: string; revision: number } | null {
	const { op_id: opId, device_id, entity_id, op_type } = change;
	// A hash in hex sorts before "g".
	const found = db
		.prepare<unknown[], { id: string; revision: number }>(`SELECT op_id AS id, clock_rev AS revision
			FROM replication_ops WHERE (op_id = ? OR (op_id > ? AND op_id < ?))
				AND device_id = ? AND entity_id = ? AND op_type = ?`)
		.all(opId, `${opId}~`, `${opId}~g`, device_id, entity_id, op_type)
		.find(({ id, revision }) => {
			const { suffix } = idAndSuffix(db, { ...change, clock_rev: revision });
			return id === opId + suffix.repeat((id.length - opId.length) / suffix.length);
		});
	return found ?? null;
}

/** The ID a device gave a change, without what `loggedOpId` adds when the ID is taken. */
export function sentOpId(db: Database, change: Change): string {
	const { opId, suffix } = idAndSuffix(db, change);
	return withoutSuffix(opId, suffix);
}

/** Whether a noted ID is one of the two that this change can be sent with. */
export function isIdOfChange(db: Database, id: string, change: Change): boolean {
	const { opId, suffix } = idAndSuffix(db, change);
	return withoutSuffix(id, suffix) === withoutSuffix(opId, suffix);
}
