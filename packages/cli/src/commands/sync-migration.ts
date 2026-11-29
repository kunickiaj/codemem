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

function sourceRowsText(rows: Array<{ source_scope_id: string; remaining_rows: number }> = []) {
	return rows
		.map(
			({ source_scope_id, remaining_rows }) =>
				`${source_scope_id}: ${remaining_rows} rows still in the older sharing setup.`,
		)
		.join("\n");
}

function reportText(report: ReturnType<typeof readLocalProjectMigrationReport>): string {
	switch (report.state) {
		case "not_applicable":
			return "This device uses basic peer sync. No Project migration is needed.";
		case "waiting_for_coordinator":
			return "Coordinator settings are missing. Existing sharing stays in effect.";
		case "local_report": {
			const counts = report.projects;
			const moves = report.project_moves;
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
				`Local filter evidence: ${report.local_filters}. Other devices have not been checked.`,
				...(moves ?? []).flatMap(({ projectName, plan, multipleSources }) => {
					if (multipleSources)
						return [`${projectName}: Needs attention. Found in more than one older sharing setup.`];
					if (!plan)
						return [`${projectName}: Needs attention. The Project could not be identified.`];
					if (plan.teamInAnotherGroup)
						return [
							`${projectName}: Needs attention. The Project and its Team use different sharing setups.`,
						];
					return [
						`${projectName}: ${plan.recipients.map(({ name }) => name).join(", ") || "No recipients found"}`,
						...plan.unlinkedDevices.map(
							({ name }) =>
								`  Waiting for ${name}. Link this device to a person in Devices, or remove it.`,
						),
						...(plan.needsAttention
							? ["  Needs attention. Current access could not be verified."]
							: []),
						...plan.newReceivers.map(({ name }) => `  ${name} will start receiving this Project.`),
						...plan.excludedDevices.map(
							({ name }) => `  ${name} will stop receiving this Project.`,
						),
					];
				}),
				report.maintenance_window,
				report.storage_fence,
			]
				.filter(Boolean)
				.join("\n");
		}
	}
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
			else
				p.log.info(
					[
						reportText(report),
						report.mode === "off" &&
							"Project migration is off on this device. No move request was sent.",
						...(report.waiting_for_devices ?? []).map(({ projectName, reason, devices }) => {
							const action = reason === "devices_not_updated" ? "Codemem updates" : "device setup";
							return `${projectName}: Waiting for ${action} on ${devices.map(({ name }) => name).join(", ")}.`;
						}),
						report.backup &&
							`Project migration backup: ${report.backup.path} (${report.backup.size_bytes} bytes).`,
					]
						.filter(Boolean)
						.join("\n"),
				);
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
