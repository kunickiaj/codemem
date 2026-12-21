import type { AccountView } from "../lib/api/account";
import type { DeviceIdentityInventoryV1 } from "../lib/api/sync";

function verifiedGoogleLabel(view: AccountView | null, identityId: string): string | null {
	if (view?.local?.identityId !== identityId) return null;
	const remote = view.remote;
	if (
		remote.kind !== "status" ||
		remote.state !== "linked" ||
		!remote.identityMatches ||
		remote.identityId !== identityId
	)
		return null;
	return remote.account?.displayName || remote.account?.email || null;
}

/** Even stale local evidence must exclude this device's person from removal and merge. */
export function sharingAccount(view: AccountView | null, inventory?: DeviceIdentityInventoryV1) {
	const localIds = new Set<string>();
	if (view?.local?.identityId) localIds.add(view.local.identityId);
	for (const item of inventory?.items ?? []) {
		if (item.isLocal && item.identityId) localIds.add(item.identityId);
	}
	return {
		isLocal: (identityId: string) => localIds.has(identityId),
		verifiedLabel: (identityId: string) => verifiedGoogleLabel(view, identityId),
	};
}

export type SharingAccount = ReturnType<typeof sharingAccount>;
