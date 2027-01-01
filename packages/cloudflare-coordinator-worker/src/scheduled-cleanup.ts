/**
 * The scheduled work of a coordinator Worker: it deletes private data whose time is up. It runs only
 * where the deployment has a cron trigger.
 *
 * The operator gets one log line with fixed words and counts. It never holds an address, an ID, a
 * URL or the text of an error, because logs are kept and read elsewhere.
 */
import {
	type CoordinatorBrowserAuthSnapshot,
	D1CoordinatorStore,
	type D1DatabaseLike,
	maintainCoordinatorBrowserAuth,
} from "@codemem/core/internal/cloudflare-coordinator";

export type CleanupOutcome =
	/** `more` means that the next run continues. */
	| { readonly outcome: "done"; readonly count: number; readonly more: boolean }
	/** There is nothing to clean: no coordinator ID in the settings, or no invitation storage. */
	| { readonly outcome: "off" }
	| { readonly outcome: "failed"; readonly step: string };

export interface CleanupReport {
	readonly signIn: CleanupOutcome;
	readonly invitations: CleanupOutcome;
}

/** Null means that the sign-in settings can't be used. */
async function cleanSignIn(
	store: D1CoordinatorStore,
	snapshot: CoordinatorBrowserAuthSnapshot | null,
): Promise<CleanupOutcome> {
	if (!snapshot) return { outcome: "failed", step: "settings" };
	const result = await maintainCoordinatorBrowserAuth(snapshot, store);
	if (result.kind === "disabled") return { outcome: "off" };
	if (result.kind === "failed") return { outcome: "failed", step: result.step };
	return { outcome: "done", count: result.processedCount, more: result.more };
}

async function endInvitations(store: D1CoordinatorStore): Promise<CleanupOutcome> {
	try {
		const result = await store.personInvitations.endExpired();
		if (!result) return { outcome: "off" };
		return { outcome: "done", count: result.ended, more: result.more };
	} catch {
		return { outcome: "failed", step: "expired_invitations" };
	}
}

/** Rejects when a part failed, because Cloudflare then lists the run as failed. */
function finish(report: CleanupReport): CleanupReport {
	if (report.signIn.outcome === "failed" || report.invitations.outcome === "failed") {
		console.warn("coordinator_cleanup_failed", report);
		throw new Error("coordinator_cleanup_failed");
	}
	console.info("coordinator_cleanup", report);
	return report;
}

/** For a database that isn't the one browser sign-in captured. Nothing reads or changes it. */
export async function refuseScheduledCleanup(): Promise<void> {
	const refused = { outcome: "failed", step: "database" } as const;
	finish({ signIn: refused, invitations: refused });
}

export async function runScheduledCleanup(
	db: D1DatabaseLike,
	snapshot: CoordinatorBrowserAuthSnapshot | null,
): Promise<CleanupReport> {
	const store = new D1CoordinatorStore(db);
	// Sign-in first: an old attempt is deleted only while its invitation still proves what it is.
	const signIn = await cleanSignIn(store, snapshot);
	const invitations = await endInvitations(store);
	return finish({ signIn, invitations });
}
