/** Why a Project without a Git remote can't be shared, by Team or by Project invite. */
export const PROJECT_IDENTITY_LOCAL_REFUSAL =
	"This Project needs a Git remote to be shared this way. Add a Git remote to the Project's repository, then try again. Nothing changed.";

/** What the Viewer answers while sharing specific Projects is paused. */
export const PROJECT_SHARES_PAUSED_CODE = "project_shares_paused";

/** Labels the controls that invited someone to specific Projects, which now explain the pause. */
export const PROJECT_SHARES_PAUSED_ACTION = "Project invitations paused…";

/** Shown to someone who pastes an invitation to specific Projects. */
export const PROJECT_INVITE_PAUSED =
	"Invitations to specific Projects are paused in this version, so this one can't be accepted. Nothing changed. A Team invitation still works, but it shares every Project the Team has.";
