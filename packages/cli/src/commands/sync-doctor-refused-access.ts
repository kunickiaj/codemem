/** The `sync doctor` lines for access that an adopted group still allows after a removal or exclusion. */
import {
	checkAndKeepRefusedAccess,
	noteLoadedAdminSecret,
	type RefusedAccessReport,
	type RefusedAccessSource,
	refusedAccessLine,
	refusedAccessSummary,
} from "@codemem/core";

/**
 * Doctor waits for other checks between reading the config and using its secret. This holds the
 * secret to its address from the start, also when another process changes the config meanwhile.
 */
export function keepSecretChecked(config: Record<string, unknown>): Record<string, unknown> {
	const secret = config.sync_coordinator_admin_secret;
	noteLoadedAdminSecret(typeof secret === "string" ? secret : null);
	return config;
}

/** Doctor asks the coordinator now, and keeps the answer for status and the Viewer. */
export async function readRefusedAccess(
	source: RefusedAccessSource,
	issues: string[],
): Promise<RefusedAccessReport> {
	const report = await checkAndKeepRefusedAccess(source);
	if (report.state === "secret_not_sent") issues.push("coordinator admin secret not sent");
	if (report.state !== "checked") return report;
	if (report.entries.length > 0)
		issues.push("devices still have access after a removal or exclusion");
	if (report.uncheckedGroups.length > 0) issues.push("access after a removal not checked");
	return report;
}

const NOT_CHECKED = "codemem didn't check whether removed or excluded devices still have access";

function doctorSummary(report: RefusedAccessReport): string | null {
	if (report.state === "no_admin_secret")
		return `${NOT_CHECKED}, because it found no coordinator admin secret in the config or in CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET.`;
	if (report.state === "secret_not_sent") return `${NOT_CHECKED}. ${report.message}`;
	return refusedAccessSummary(report);
}

export function printRefusedAccess(
	report: RefusedAccessReport,
	{ db, dbPath, config }: { db?: string; dbPath?: string; config?: string },
): void {
	const summary = doctorSummary(report);
	if (summary) console.log(`- ${summary}`);
	if (report.state !== "checked") return;
	for (const entry of report.entries) console.log(`  - ${refusedAccessLine(entry)}`);
	if (report.withoutSecret && report.entries.length > 0)
		console.log(
			"  This is an earlier check. To run these commands here, set CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET first.",
		);
	const given = [...(db || dbPath ? ["--db-path"] : []), ...(config ? ["--config"] : [])];
	if (given.length > 0 && report.entries.some(({ command }) => command !== null))
		console.log(`  Run these commands with the same ${given.join(" and ")} as this one.`);
}

export function refusedAccessJson(report: RefusedAccessReport) {
	const { state } = report;
	if (state === "secret_not_sent") return { refused_access: { state, reason: report.reason } };
	if (state !== "checked") return { refused_access: { state } };
	return {
		refused_access: {
			state,
			checked_at: report.checkedAt,
			entries: report.entries,
			unchecked_groups: report.uncheckedGroups,
		},
	};
}
