/*
 * The Spaces every device has under the same ID. They never leave the device, so no coordinator
 * may manage one. This module imports nothing, because the coordinator Worker loads it too.
 */

export const LOCAL_DEFAULT_SCOPE_ID = "local-default";

/**
 * Scope id used by the conservative migration backfill for legacy shared
 * memories that cannot yet be assigned to a concrete team/org scope. Single
 * source of truth: filters.ts and scope-backfill.ts re-import this so the
 * read-visibility predicate and the backfill agree on one literal.
 */
export const LEGACY_SHARED_REVIEW_SCOPE_ID = "legacy-shared-review";

export const RESERVED_SPACES: ReadonlyArray<{ scopeId: string; label: string }> = [
	{ scopeId: LOCAL_DEFAULT_SCOPE_ID, label: "Local only" },
	{ scopeId: LEGACY_SHARED_REVIEW_SCOPE_ID, label: "Legacy shared review" },
];

export function isReservedSpaceId(scopeId: string): boolean {
	const id = scopeId.trim();
	return RESERVED_SPACES.some((space) => space.scopeId === id);
}
