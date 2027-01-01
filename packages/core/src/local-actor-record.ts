/** The row of this device's own person among the people that the store knows. */
import { and, eq, ne } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";
import type { MemoryStore } from "./store.js";

export function isPendingCaptureActorConflict(error: unknown): error is Error {
	return (
		error instanceof Error &&
		error.constructor === Error &&
		error.message === "device_adoption_actor_conflict"
	);
}

/**
 * Whether this device's identity may claim its actor row. Throws when another
 * process retired the identity; false preserves a pending capture conflict.
 */
function localIdentityMayClaimActor(store: MemoryStore): boolean {
	// A stale process must not re-flag the Identity a local switch retired.
	store.assertLocalIdentityCurrent();
	try {
		store.assertPendingLocalCaptureAdoptionActors();
	} catch (error) {
		if (isPendingCaptureActorConflict(error)) {
			// Preserve the conflict for explicit adoption instead of repairing it on restart.
			return false;
		}
		throw error;
	}
	return true;
}

/** Exactly one local actor row, and it is this device's actor: the state the repair writes. */
function localActorRecordCurrent(store: MemoryStore): boolean {
	const rows = store.db
		.prepare("SELECT actor_id, is_local FROM actors WHERE is_local = 1 OR actor_id = ?")
		.all(store.actorId) as Array<{ actor_id: string; is_local: number }>;
	return rows.length === 1 && rows[0]?.actor_id === store.actorId && rows[0]?.is_local === 1;
}

/** False leaves the conflict untouched; callers must check before claiming or merging identity. */
export function ensureLocalActorRecord(store: MemoryStore): boolean {
	// Reads call this on every request. When the row is already right and no local
	// capture awaits adoption, check it without the write transaction, which waits
	// for any other writer. Pending capture keeps the write reservation, so its
	// actor check and repair cannot be split by another connection's commit.
	if (!store.hasPendingLocalCapture() && localActorRecordCurrent(store)) {
		return localIdentityMayClaimActor(store);
	}
	return store.db
		.transaction(() => {
			if (!localIdentityMayClaimActor(store)) return false;
			persistLocalActorRecord(store);
			return true;
		})
		.immediate();
}

function persistLocalActorRecord(store: MemoryStore): void {
	const d = drizzle(store.db);
	const now = new Date().toISOString();
	// Invariant: exactly one row in `actors` has is_local=1, and it is the
	// row whose actor_id matches store.actorId. Stale is_local=1 rows can
	// appear when a device's actor_id changes (config edit, regenerated
	// device keys, DB copied from another machine). Demote any such rows
	// before ensuring the canonical local row exists.
	d.update(schema.actors)
		.set({ is_local: 0, updated_at: now })
		.where(and(eq(schema.actors.is_local, 1), ne(schema.actors.actor_id, store.actorId)))
		.run();
	const existing = d
		.select({ actor_id: schema.actors.actor_id, is_local: schema.actors.is_local })
		.from(schema.actors)
		.where(eq(schema.actors.actor_id, store.actorId))
		.get();
	if (existing) {
		// Row already exists for the canonical local actor id; the demotion
		// above guarantees it is the only is_local=1 row, but the row itself
		// may have been previously set to is_local=0 (e.g. via a stale demote
		// from an even earlier identity). Re-mark it as local idempotently.
		if (existing.is_local !== 1) {
			d.update(schema.actors)
				.set({ is_local: 1, updated_at: now })
				.where(eq(schema.actors.actor_id, store.actorId))
				.run();
		}
		return;
	}
	d.insert(schema.actors)
		.values({
			actor_id: store.actorId,
			display_name: store.actorDisplayName,
			is_local: 1,
			status: "active",
			merged_into_actor_id: null,
			created_at: now,
			updated_at: now,
		})
		.run();
}
