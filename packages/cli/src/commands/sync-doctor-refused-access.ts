/** The `sync doctor` lines for access that an adopted group still allows after a removal or exclusion. */
import {
	checkAndKeepRefusedAccess,
	type RefusedAccessReport,
	type RefusedAccessSource,
	refusedAccessLine,
	refusedAccessSummary,
} from "@codemem/core";

/** Doctor asks the coordinator now, and keeps the answer for status and the Viewer. */
export async function readRefusedAccess(
	source: RefusedAccessSource,
	issues: string[],
): Promise<RefusedAccessReport> {
	const report = await checkAndKeepRefusedAccess(source);
	if (report.state !== "checked") return report;
	if (report.entries.length > 0)
		issues.push("devices still have access after a removal or exclusion");
	if (report.uncheckedGroups.length > 0) issues.push("access after a removal not checked");
	return report;
}

const NO_SECRET =
	"Whether devices in a group whose access the coordinator manages still have access after a removal or exclusion wasn't checked, because the coordinator admin secret isn't saved in this device's config.";

export function printRefusedAccess(
	report: RefusedAccessReport,
	{ db, dbPath, config }: { db?: string; dbPath?: string; config?: string },
): void {
	const summary = report.state === "no_admin_secret" ? NO_SECRET : refusedAccessSummary(report);
	if (summary) console.log(`- ${summary}`);
	if (report.state !== "checked") return;
	for (const entry of report.entries) console.log(`  - ${refusedAccessLine(entry)}`);
	const given = [...(db || dbPath ? ["--db-path"] : []), ...(config ? ["--config"] : [])];
	if (given.length > 0 && report.entries.some(({ command }) => command !== null))
		console.log(`  Run these commands with the same ${given.join(" and ")} as this one.`);
}

export const refusedAccessJson = (report: RefusedAccessReport) => ({
	refused_access:
		report.state === "checked"
			? {
					state: report.state,
					checked_at: report.checkedAt,
					entries: report.entries,
					unchecked_groups: report.uncheckedGroups,
				}
			: { state: report.state },
});
