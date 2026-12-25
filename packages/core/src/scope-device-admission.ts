import type { Database } from "./db.js";
import { getAnyRecipientPolicyDenyOverlayForScopeDevice } from "./recipient-policy-deny-overlay.js";
import { teamGroupConflictRefusesScope } from "./team-group-conflict-admission.js";
import { teamMemberRemovalRefusesScope } from "./team-member-removal-admission.js";
import { teamSetupRefusesScope } from "./team-setup-scope-admission.js";

/**
 * Whether a device is refused a scope regardless of its cached membership: a
 * recipient policy deny overlay names the pair, a reviewed setup Team's current
 * state refuses it, the device's person was removed from a Team whose
 * Projects the scope holds, or the device's person is a member of such a Team
 * whose coordinator group is a conflict. Every check that admits a device to a scope asks
 * this. Add new current-state rules here or in the function below, not beside them.
 */
export function isScopeDeviceAdmissionRefused(
	db: Database,
	input: { scopeId: string; deviceId: string },
): boolean {
	return isRefusedApartFromTeamRemoval(db, input) || teamMemberRemovalRefusesScope(db, input);
}

/**
 * Whether a rule other than a Team member removal refuses the device the scope.
 * This never admits a device. Only cleanup of the legacy review asks it, to tell
 * whether that removal is the only rule that refuses the review.
 */
export function isRefusedApartFromTeamRemoval(
	db: Database,
	input: { scopeId: string; deviceId: string },
): boolean {
	return (
		getAnyRecipientPolicyDenyOverlayForScopeDevice(db, input) != null ||
		teamSetupRefusesScope(db, input) ||
		teamGroupConflictRefusesScope(db, input)
	);
}
