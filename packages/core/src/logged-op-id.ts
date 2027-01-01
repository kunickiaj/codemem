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

/** Without every repeat of the suffix at its end. */
function withoutSuffix(id: string, suffix: string): string {
	let end = id.length;
	while (end > suffix.length && id.endsWith(suffix, end)) end -= suffix.length;
	return id.slice(0, end);
}

/** The only two IDs a change can have in a log: its own, and the one it gets when that is taken. */
function idsOf(db: Database, change: Change): { own: string; longer: string } {
	const [opId, ...identity] = asStored(db, change);
	const suffix = `~${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`;
	const own = withoutSuffix(opId, suffix);
	return { own, longer: own + suffix };
}

/** Whether an ID ends like a longer one, so it may be the longer ID of another change. */
const endsInHash = (id: string): boolean => /^~[0-9a-f]{64}$/.test(id.slice(-65));

/**
 * The ID a change has in this device's log, and whether it is there. An ID alone doesn't say which
 * change it stands for, because another device can have used it for a change of its own. A logged
 * change is the same one when it is by the same device, for the same memory, and of the same type and
 * revision. Otherwise the later change is logged under the ID followed by `~` and a hash of these
 * four. It is found there also once the first change is pruned.
 *
 * The hash covers only what is sent beside the ID. Only its own change is logged under a longer ID:
 * one that was sent with the longer ID of another change gets a hash of its own behind it. So no
 * other change can take it.
 *
 * A device logs its own changes by the same rule and sends them under the ID they are logged under.
 * So the same change can come from one device under both IDs, and it counts once.
 */
export function loggedOpId(db: Database, change: Change): { id: string; logged: boolean } {
	const { own, longer } = idsOf(db, change);
	const isSameChange = db
		.prepare<unknown[], number>(`SELECT
			device_id = ? AND entity_id = ? AND op_type = ? AND clock_rev = ?
			FROM replication_ops WHERE op_id = ?`)
		.pluck();
	const { device_id, entity_id, op_type, clock_rev } = change;
	const look = (id: string) => isSameChange.get(device_id, entity_id, op_type, clock_rev, id);
	const atOwn = look(own);
	if (atOwn) return { id: own, logged: true };
	if (look(longer)) return { id: longer, logged: true };
	const ownIsFree = atOwn === undefined && !endsInHash(own);
	return { id: ownIsFree ? own : longer, logged: false };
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
			const { own, longer } = idsOf(db, { ...change, clock_rev: revision });
			return id === own || id === longer;
		});
	return found ?? null;
}

/** The ID a device gave a change, without what `loggedOpId` adds when the ID is taken. */
export const sentOpId = (db: Database, change: Change): string => idsOf(db, change).own;

/** Whether a noted ID is one that this change can be sent with. */
export const isIdOfChange = (db: Database, id: string, change: Change): boolean =>
	sentOpId(db, { ...change, op_id: id }) === sentOpId(db, change);
