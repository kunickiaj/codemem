/** The `sync doctor` lines for access that this device refuses and an adopted group still allows. */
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
	if (report.entries.length > 0) issues.push("refused devices still have access");
	if (report.uncheckedGroups.length > 0) issues.push("refused devices not checked");
	return report;
}

const NO_SECRET =
	"Whether refused devices still have access in an adopted group wasn't checked, because the coordinator admin secret isn't saved in this device's config.";

export function printRefusedAccess(report: RefusedAccessReport): void {
	const summary = report.state === "no_admin_secret" ? NO_SECRET : refusedAccessSummary(report);
	if (summary) console.log(`- ${summary}`);
	if (report.state !== "checked") return;
	for (const entry of report.entries) console.log(`  - ${refusedAccessLine(entry)}`);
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
