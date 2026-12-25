/**
 * "Remove from this device" in the Feed: one copy of someone else's memory from before Spaces.
 *
 * One path answers both steps. Given the revision the Feed showed, it prepares the removal and
 * returns the current copy to confirm. Given that confirmation, it removes the copy.
 *
 * Only a Viewer that is known to listen on this machine alone offers or runs it. This check is
 * separate from the network admin guard, so CODEMEM_VIEWER_ALLOW_NETWORK_ADMIN can't open it.
 */

import { createHash } from "node:crypto";
import {
	canRemoveLocalCopy,
	LEGACY_SHARED_REVIEW_SCOPE_ID,
	type MemoryStore,
	prepareLocalCopyRemoval,
	removeLocalCopy,
	tableExists,
} from "@codemem/core";
import {
	type LocalCopyDetails,
	type LocalCopyRemovalResponse,
	projectFeedItem,
} from "@codemem/core/feed-contract";
import type { Hono } from "hono";
import { z } from "zod";
import { type ViewerAuthorityOptions, viewerListenerReach } from "../viewer-authority.js";

type FeedRow = Record<string, unknown>;

const memory_id = z.number().int().positive();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const removalRequest = z.union([
	z.object({ memory_id, revision: hash }).strict(),
	z.object({ memory_id, confirmation: hash }).strict(),
]);

const REFUSALS = { not_found: 404, changed: 409, not_eligible: 409 } as const;
type Outcome = LocalCopyRemovalResponse | { status: keyof typeof REFUSALS };

export interface LocalCopyRemovalOptions {
	getStore: () => MemoryStore;
	/** The listener this Viewer is bound to. Without it, nothing is offered or removed. */
	authority?: ViewerAuthorityOptions;
	/** The active copy as the Feed lists it, or null when this device can't read it. */
	readCopy: (store: MemoryStore, memoryId: number) => FeedRow | null;
}

function onThisMachineOnly(authority: ViewerAuthorityOptions | undefined): boolean {
	return (
		authority !== undefined &&
		viewerListenerReach(authority, { requireBoundAddress: true }) === "this_machine"
	);
}

/** The identity that no other stored copy ever gets, or null before the copy has one. */
function copyIdentity(store: MemoryStore, copy: FeedRow): unknown {
	if (!tableExists(store.db, "memory_copy_identities")) return null;
	const identity = store.db
		.prepare("SELECT copy_id FROM memory_copy_identities WHERE memory_id = ?")
		.pluck()
		.get(copy.id);
	return identity ?? null;
}

/**
 * Names one stored copy and all the Feed has of it, so an old card can't start a removal. The
 * scope is left out because sorting may file the copy while its card is open. A copy without an
 * identity is told apart by its columns alone, and gets a new revision once it has one.
 */
function shownRevision(store: MemoryStore, copy: FeedRow): string {
	const { scope_id: _scope, ...shown } = copy;
	return createHash("sha256")
		.update(JSON.stringify([copyIdentity(store, copy), shown]))
		.digest("hex");
}

/** For each Feed row, the revision whose removal this Viewer offers. Reads only. */
export function localCopyRevisions(
	store: MemoryStore,
	authority: ViewerAuthorityOptions | undefined,
): (row: FeedRow) => string | undefined {
	if (!onThisMachineOnly(authority)) return () => undefined;
	return (row) => {
		// The full check reads the memory again, so rule out other memories by what is loaded.
		if (row.owned_by_self !== false) return undefined;
		if (row.scope_id && row.scope_id !== LEGACY_SHARED_REVIEW_SCOPE_ID) return undefined;
		return canRemoveLocalCopy(store, Number(row.id)) ? shownRevision(store, row) : undefined;
	};
}

function detailsOf(copy: FeedRow): LocalCopyDetails {
	const { kind, title, project, created_at, resolved_actor_display_name } = projectFeedItem({
		item: copy,
		contextRevision: "",
	});
	return { kind, title, project, created_at, resolved_actor_display_name };
}

/** Holds the write lock throughout, so the copy it checks is the copy it returns to confirm. */
function prepare(
	store: MemoryStore,
	{ memory_id, revision }: { memory_id: number; revision: string },
	readCopy: LocalCopyRemovalOptions["readCopy"],
): Outcome {
	return store.db
		.transaction((): Outcome => {
			const copy = readCopy(store, memory_id);
			// Checked first, because preparing gives the copy an identity if it has none.
			const isShown = copy !== null && shownRevision(store, copy) === revision;
			if (!isShown && canRemoveLocalCopy(store, memory_id)) return { status: "changed" };
			const prepared = prepareLocalCopyRemoval(store, memory_id);
			if (prepared.status !== "ready") return prepared;
			if (!copy) return { status: "not_found" };
			return { ...prepared, revision: shownRevision(store, copy), memory: detailsOf(copy) };
		})
		.immediate();
}

function isSqliteBusy(error: unknown): boolean {
	const code = error instanceof Error && "code" in error ? String(error.code) : "";
	return code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED");
}

export function registerLocalCopyRemoval(app: Hono, options: LocalCopyRemovalOptions): void {
	app.post("/api/memories/remove-local-copy", async (c) => {
		c.header("Cache-Control", "no-store");
		if (!onThisMachineOnly(options.authority))
			return c.json({ error: "local_viewer_required" }, 403);
		const parsed = removalRequest.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
		const request = parsed.data;
		try {
			const store = options.getStore();
			const outcome: Outcome =
				"revision" in request
					? prepare(store, request, options.readCopy)
					: removeLocalCopy(store, request.memory_id, request.confirmation);
			if (outcome.status in REFUSALS) {
				const refusal = outcome.status as keyof typeof REFUSALS;
				return c.json({ error: refusal }, REFUSALS[refusal]);
			}
			return c.json(outcome);
		} catch (error) {
			if (isSqliteBusy(error)) return c.json({ error: "busy" }, 503);
			return c.json({ error: "removal_failed" }, 500);
		}
	});
}
