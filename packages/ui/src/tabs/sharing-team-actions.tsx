import type { RecipientPolicyIntentGraphV1, renameRecipientPolicyTeam } from "../lib/api/sync";
import { RecipientPolicyTeamDevices } from "./recipient-policy-team-devices";
import {
	RecipientPolicyTeamMemberRemoval,
	type TeamMemberRemovalActions,
} from "./recipient-policy-team-member-removal";
import { RecipientPolicyTeamSettings } from "./recipient-policy-team-settings";
import type { SharingAccount } from "./sharing-account";

export interface TeamActions {
	onTeamRenamed?: () => Promise<unknown> | unknown;
	renameTeam?: typeof renameRecipientPolicyTeam;
	onTeamMemberRemoved?: () => Promise<unknown> | unknown;
	teamMemberRemovalActions?: TeamMemberRemovalActions;
	onInviteTeammate?: (teamId: string) => void;
}

export function SharingTeamActions({
	team,
	members,
	account,
	disabled,
	allowRemoval,
	actions,
}: {
	team: RecipientPolicyIntentGraphV1["teams"][number];
	members: { identityId: string; displayName: string }[];
	account: SharingAccount;
	disabled: boolean;
	allowRemoval: boolean;
	actions: TeamActions;
}) {
	const removable = members.filter((member) => !account.isLocal(member.identityId));
	return (
		<>
			<RecipientPolicyTeamSettings
				disabled={disabled}
				displayName={team.displayName}
				onRenamed={actions.onTeamRenamed}
				renameTeam={actions.renameTeam}
				teamId={team.teamId}
			/>
			{allowRemoval ? (
				<RecipientPolicyTeamMemberRemoval
					actions={actions.teamMemberRemovalActions}
					disabled={disabled}
					isOwn={account.isLocal}
					members={removable}
					onRemoved={actions.onTeamMemberRemoved}
					teamId={team.teamId}
					teamName={team.displayName}
				/>
			) : null}
			<RecipientPolicyTeamDevices
				disabled={disabled}
				displayName={team.displayName}
				onChanged={actions.onTeamRenamed}
				onInvite={actions.onInviteTeammate && (() => actions.onInviteTeammate?.(team.teamId))}
				teamId={team.teamId}
			/>
		</>
	);
}
