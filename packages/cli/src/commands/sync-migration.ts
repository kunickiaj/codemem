import * as p from "@clack/prompts";
import {
	connectReadOnly,
	getCodememConfigPath,
	readCodememConfigFileForMutation,
	readLocalProjectMigrationReport,
	resolveDbPath,
} from "@codemem/core";
import { Command } from "commander";
import { helpStyle } from "../help-style.js";
import {
	addConfigOption,
	addDbOption,
	addJsonOption,
	type ConfigOpts,
	type DbOpts,
	emitJsonError,
	type JsonOpts,
	resolveDbOpt,
} from "../shared-options.js";

function sourceRowsText(rows: Array<{ label: string; remaining_rows: number }> = []) {
	return rows
		.map(
			({ label, remaining_rows }) =>
				`${label}: ${remaining_rows} ${remaining_rows === 1 ? "memory still in this older sharing setup" : "memories still in this older sharing setup"}.`,
		)
		.join("\n");
}

const STAYS = "Stays in its older sharing setup because";

type MigrationReport = ReturnType<typeof readLocalProjectMigrationReport>;
type ReportProject = NonNullable<
	Extract<MigrationReport, { state: "local_report" }>["project_moves"]
>[number];

function plannedProjectLines(
	{ projectName, plan, multipleSources, mappingConflict }: ReportProject,
	deviceWait: boolean,
): string[] {
	if (multipleSources) return [`${projectName}: ${STAYS} it was found in more than one.`];
	if (!plan) return [`${projectName}: Add a Git remote to identify this Project.`];
	if (mappingConflict)
		return [`${projectName}: ${STAYS} this device already shares it another way.`];
	if (plan.teamInAnotherGroup && !deviceWait)
		return [`${projectName}: ${STAYS} its Team belongs to another coordinator group.`];
	return [
		`${projectName}: ${recipientNames(plan.recipients)}`,
		...teamPlanNotices(plan, deviceWait),
		...(deviceWait
			? []
			: plan.unlinkedDevices.map(
					({ name }) => `  In Devices, link ${name} to a person or remove it.`,
				)),
		...plan.newReceivers.map(({ name }) => `  ${name} will start receiving this Project.`),
		...plan.excludedDevices.map(({ name }) => `  ${name} will stop receiving this Project.`),
	];
}

function reportText(report: MigrationReport): string {
	switch (report.state) {
		case "not_applicable":
			return "This device uses basic peer sync. No Project migration is needed.";
		case "waiting_for_coordinator":
			return "Coordinator settings are missing. Existing sharing stays in effect.";
		case "local_report": {
			const counts = report.projects;
			const moves = report.project_moves;
			const waiting = new Set(
				report.waiting_for_devices?.map(({ projectIdentity }) => projectIdentity),
			);
			const observed = counts
				? `Locally authored rows in older setups: ${counts.own_source_rows}.`
				: "The local Project inventory is unavailable.";
			return [
				...(moves
					? [
							`Project candidates: ${moves.length}. Projects in multiple setups: ${moves.filter((project) => project.multipleSources).length}.`,
						]
					: []),
				observed,
				sourceRowsText(report.adopted_sources),
				...(report.unmatched_received ?? []).map(
					({ label, memoryCount }) =>
						`${label}: ${memoryCount} ${memoryCount === 1 ? "memory" : "memories"} from other devices can’t be matched to a Project yet.`,
				),
				`Local filter evidence: ${report.local_filters}. Other devices have not been checked.`,
				...(moves ?? []).flatMap((project) =>
					plannedProjectLines(project, waiting.has(project.projectIdentity)),
				),
				report.maintenance_window,
				report.storage_fence,
			]
				.filter(Boolean)
				.join("\n");
		}
	}
}

function teamPlanNotices(
	plan: {
		skippedAssumedTeam?: string;
		formerTeamMembers?: string[];
		needsAttention: boolean;
	},
	deviceWait: boolean,
) {
	const lines: string[] = [];
	if (plan.skippedAssumedTeam)
		lines.push(
			`  ${plan.skippedAssumedTeam} is not a recipient because some Team members do not receive this Project.`,
		);
	if (deviceWait) return lines;
	if (plan.formerTeamMembers?.length)
		lines.push(
			`  Share this Project directly with ${plan.formerTeamMembers.join(", ")} or deactivate them.`,
		);
	else if (plan.needsAttention) lines.push(`  ${STAYS} its current access couldn't be confirmed.`);
	return lines;
}

function recipientNames(recipients: ReadonlyArray<{ name: string }>): string {
	return recipients.map(({ name }) => name).join(", ") || "No recipients found";
}

function reportOutput(report: MigrationReport): string {
	return [
		reportText(report),
		report.mode === "off" && "Project migration is off on this device. No move request was sent.",
		report.state === "local_report" &&
			report.project_discovery_requires_https &&
			"The coordinator URL uses HTTP. Codemem sends and reads Project lists only over HTTPS. Projects the admin device can only discover from those lists stay in their older sharing setups.",
		report.coordinator_refresh_incomplete && "The last coordinator refresh did not finish.",
		report.mode === "on" &&
			"On startup, this device gives the coordinator up to 15 seconds to check for Project moves before syncing. If the check fails, syncing starts anyway.",
		...(report.waiting_for_devices ?? []).map(({ projectName, reason, devices }) => {
			const names = devices.map(({ name }) => name).join(", ");
			if (reason === "devices_not_updated")
				return `${projectName}: Waiting for ${names}. Update Codemem there and turn on Project migration.`;
			return `${projectName}: Waiting for ${names} to finish setup. This clears when ${devices.length === 1 ? "the device next syncs" : "the devices next sync"}.`;
		}),
		report.backup &&
			`Project migration backup: ${report.backup.path} (${report.backup.size_bytes} bytes).`,
	]
		.filter(Boolean)
		.join("\n");
}

function migrationStatus(opts: DbOpts & ConfigOpts & JsonOpts) {
	try {
		// The normal config reader treats damaged files as empty, which could
		// misidentify a coordinator-managed store as a basic peer install.
		const config = readCodememConfigFileForMutation(opts.config ?? getCodememConfigPath());
		if (
			config.status !== "valid" &&
			(config.status !== "missing" || opts.config || process.env.CODEMEM_CONFIG)
		) {
			throw new Error("migration_config_unavailable");
		}
		const db = connectReadOnly(resolveDbPath(resolveDbOpt(opts)));
		try {
			const report = readLocalProjectMigrationReport(
				db,
				config.status === "valid" ? config.data : {},
			);
			if (opts.json) process.stdout.write(`${JSON.stringify(report)}\n`);
			else p.log.info(reportOutput(report));
		} finally {
			db.close();
		}
	} catch {
		const message =
			"Could not read the migration report. Check the database and configuration paths.";
		if (opts.json) emitJsonError("migration_report_unavailable", message);
		else {
			p.log.error(message);
			process.exitCode = 1;
		}
	}
}

export function buildSyncMigrationCommand(): Command {
	const status = new Command("status")
		.configureHelp(helpStyle)
		.description("Report local Project sharing data without changing access");
	addDbOption(status);
	addConfigOption(status);
	addJsonOption(status);
	status.action(migrationStatus);
	return new Command("migration")
		.configureHelp(helpStyle)
		.description("Inspect the Project sharing migration")
		.addCommand(status);
}
