/**
 * Share exact Projects ships paused. The first Project record a share publishes lets other devices
 * move their own memories, and nothing yet proves that the devices those memories then reach are
 * the ones the owner reviewed. A later check can't take the record back. While this is true,
 * nothing creates, accepts, resumes or retries one of these shares. Shares that finished keep
 * working, and so do Teams, added devices and removals.
 */
export const EXACT_PROJECT_SHARES_PAUSED: boolean = true;

/** What every HTTP route answers, with status 409. */
export const PROJECT_SHARES_PAUSED_REFUSAL = {
	error: "project_shares_paused",
	detail:
		"Invitations to specific Projects are paused in this version. They can't be created, accepted or finished. Nothing changed. A Team invitation still works, but it shares every Project the Team has.",
} as const;

/** The same refusal for callers inside the process. */
export class ProjectSharesPausedError extends Error {
	readonly code = PROJECT_SHARES_PAUSED_REFUSAL.error;
	readonly status = 409;
	constructor() {
		super(PROJECT_SHARES_PAUSED_REFUSAL.detail);
		this.name = "ProjectSharesPausedError";
	}
}
