import type { RecipientPolicyIntentGraphV1 } from "../lib/api/sync";
import {
	type PersonSettingsActions,
	RecipientPolicyPersonSettings,
} from "./recipient-policy-person-settings";
import type { SharingAccount } from "./sharing-account";

export interface IdentityActions {
	onPeopleChanged?: () => Promise<unknown> | unknown;
	personActions?: PersonSettingsActions;
}

export function SharingIdentityActions({
	identity,
	activeIdentities,
	account,
	disabled,
	accessChangesAllowed,
	actions,
}: {
	identity: RecipientPolicyIntentGraphV1["identities"][number];
	activeIdentities: RecipientPolicyIntentGraphV1["identities"];
	account: SharingAccount;
	disabled: boolean;
	accessChangesAllowed: boolean;
	actions: IdentityActions;
}) {
	if (account.isLocal(identity.identityId)) return null;
	const mergeTargets = activeIdentities
		.filter((candidate) => candidate.identityId !== identity.identityId)
		.map(({ identityId, displayName }) => {
			const name = account.verifiedLabel(identityId) || displayName;
			return { identityId, label: account.isLocal(identityId) ? `${name} (you)` : name };
		});
	return (
		<RecipientPolicyPersonSettings
			accessChangesAllowed={accessChangesAllowed}
			actions={actions.personActions}
			disabled={disabled}
			displayName={identity.displayName}
			identityId={identity.identityId}
			mergeTargets={mergeTargets}
			onChanged={actions.onPeopleChanged}
		/>
	);
}
