import {
	askWithin,
	CoordinatorAccessEditError,
	coordinatorApproveInvitedPersonAction,
	coordinatorListDevicesAction,
	coordinatorListScopesAction,
	coordinatorReviewInvitedPersonAction,
	type InvitedPersonReviewView,
	isStrictRecipientPolicyId,
	shortPersonId,
} from "@codemem/core";
import { type Coordinator, deviceLabels, Refused } from "./space-access.js";
import { labelsFor } from "./space-access-people.js";
import { signedTarget } from "./team-access.js";

/*
 * An admin's review and approval of a person who signed in from a Team invitation. The coordinator
 * plans and checks everything. These put names on its answer and say what stopped an approval.
 */

export interface InvitationGroup {
	readonly coordinator: Coordinator;
	readonly groupId: string;
}

export interface InvitationTeam extends InvitationGroup {
	readonly teamId: string;
}

const CHANGED = "This invitation changed while you were reviewing it. Review it again.";
const APPROVED = "This invitation was already approved. Reload the page.";
const CHANGED_CODES = new Set([
	"approval_plan_changed",
	"review_changed",
	"audience_plan_changed",
	"audience_projects_changed",
]);

/** What stopped a review or an approval. The coordinator's own advice comes first. */
export function translated(error: unknown): unknown {
	if (!(error instanceof CoordinatorAccessEditError)) return error;
	if (error.mayHaveApplied)
		return new Refused("unconfirmed", {
			detail:
				"The coordinator didn't confirm the approval. Review the invitation again to see whether it was saved.",
		});
	if (error.guidance) return new Refused("refused", { detail: error.guidance });
	if (error.code === "upgrade_confirmation_required") return new Refused("upgrade_unconfirmed");
	if (CHANGED_CODES.has(error.code)) return new Refused("refused", { detail: CHANGED });
	if (error.code === "invitation_approved") return new Refused("refused", { detail: APPROVED });
	if (error.code === "claim_not_approvable")
		return new Refused("refused", {
			detail: "This invitation can't be approved. Reload the page.",
		});
	return error;
}

const TEAM_NAME_SQL = "SELECT display_name FROM policy_teams WHERE team_id = ?";

/** What the coordinator is asked about, with the Team's name as this device shows it. */
function asked({ coordinator, groupId, teamId }: InvitationTeam, invitationId: string) {
	if (!isStrictRecipientPolicyId(invitationId)) throw new Refused("invalid_input");
	const target = signedTarget(coordinator);
	if (!target) throw new Refused("no_device_key");
	const name = coordinator.store.db.prepare(TEAM_NAME_SQL).pluck().get(teamId) as
		| string
		| undefined;
	const person = { groupId, invitationId, teamId, teamName: name?.trim() || null };
	return { target, person };
}

export async function names({ coordinator, groupId }: InvitationGroup) {
	const { remoteUrl, adminSecret, work } = coordinator;
	const admin = { remoteUrl, adminSecret, groupId };
	const [devices, scopes] = await askWithin(work, () =>
		Promise.all([
			coordinatorListDevicesAction({ ...admin, includeDisabled: true }),
			coordinatorListScopesAction({ ...admin, requireList: true }),
		]),
	);
	const spaces = new Map(scopes.map((scope) => [scope.scope_id, scope.label]));
	const device = deviceLabels(
		devices,
		devices.map((row) => row.device_id),
	);
	const enrolled = new Set(devices.map((row) => row.device_id));
	const space = (id: string) => spaces.get(id) || "Unnamed Space";
	return { space, spaceLabels: spaces, device, enrolled };
}

const PEOPLE_SQL = "SELECT actor_id, display_name FROM actors";

/** This device's name for a person, and their short ID, which no other person here has. */
export function personLabel({ coordinator }: InvitationGroup, identityId: string) {
	const rows = coordinator.store.db.prepare(PEOPLE_SQL).raw().all() as [string, string | null][];
	return labelsFor(new Map(rows), [identityId], "", shortPersonId)(identityId);
}

async function described(team: InvitationTeam, view: InvitedPersonReviewView) {
	const { space, device, enrolled } = await names(team);
	const { name: personName, shortId } = personLabel(team, view.identityId);
	// A new person's device isn't registered yet, so it goes by the name that they compared.
	const labelled = (id: string) =>
		enrolled.has(id) ? device(id) : { ...device(id), name: view.device.name };
	return {
		person: view.person,
		/**
		 * The approval is for the person with this ID. The name is only this device's record of
		 * them, so the page shows both.
		 */
		shortId,
		name: view.person === "known" ? personName || null : null,
		device: view.device,
		teamName: view.teamName,
		digest: view.digest,
		approval: view.approval && {
			approvedAt: view.approval.approvedAt,
			needsApprovalAgain: view.approval.needsApprovalAgain,
		},
		/** Sent back with the approval when an earlier one has to be replaced. */
		replaces: view.approval?.needsApprovalAgain ? view.approval.approvalId : null,
		reviewedDevicesOnly: view.contents.deviceMode === "reviewed_allowlist",
		spaces: view.scopes.map((change) => ({
			spaceId: change.scopeId,
			name: space(change.scopeId),
			gains: change.gains.map(labelled),
			loses: change.loses.map(labelled),
			projects:
				view.projects
					.find(({ scopeId }) => scopeId === change.scopeId)
					?.projects.map((project) => project.projectName) ?? null,
		})),
		/** Spaces that a new person's device can already read. */
		currentSpaces: view.currentScopes.map(({ scopeId, archived }) => ({
			name: space(scopeId),
			archived,
		})),
		/** Spaces of the Team that give nobody access now. */
		archivedSpaces: view.archivedScopeIds.map(space),
		warnings: view.warnings.map((warning) => warning.message),
		needsUpgradeConfirmation: view.needsUpgradeConfirmation,
	};
}

export async function reviewInvitedPerson(team: InvitationTeam, invitationId: string) {
	const { target, person } = asked(team, invitationId);
	const view = await coordinatorReviewInvitedPersonAction(target, person).catch((error) => {
		throw translated(error);
	});
	return described(team, view);
}

export async function approveInvitedPerson(
	team: InvitationTeam,
	invitationId: string,
	body: Record<string, unknown> | null,
) {
	const { digest, replaces = null, adminDevicesUpgraded } = body ?? {};
	if (typeof digest !== "string" || digest === "") throw new Refused("invalid_input");
	if (replaces !== null && typeof replaces !== "string") throw new Refused("invalid_input");
	const { target, person } = asked(team, invitationId);
	const input = {
		...person,
		digest,
		replaces,
		adminDevicesUpgraded: adminDevicesUpgraded === true,
	};
	// "Already approved" stays a refusal: nothing says that it was this reviewed plan.
	const { result } = await coordinatorApproveInvitedPersonAction(target, input).catch((error) => {
		throw translated(error);
	});
	return { result };
}
