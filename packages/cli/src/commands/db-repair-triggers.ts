import * as p from "@clack/prompts";
import {
	type AuthorTriggerRepair,
	planAuthorTriggerRepair,
	repairAuthorTriggers,
} from "@codemem/core";
import { Command } from "commander";
import { helpStyle } from "../help-style.js";
import {
	addDbOption,
	addJsonOption,
	type DbOpts,
	emitJsonError,
	resolveDbOpt,
} from "../shared-options.js";

type RepairOptions = DbOpts & { dryRun?: boolean; json?: boolean };

export function createDatabaseRepairTriggersCommand(name = "repair-triggers"): Command {
	const command = new Command(name)
		.configureHelp(helpStyle)
		.description("Restore lost database triggers and remove the records they no longer checked")
		.option("--dry-run", "show what the repair would remove without writing");
	addDbOption(command);
	addJsonOption(command);
	command.action(runRepair);
	return command;
}

function runRepair(options: RepairOptions): void {
	const dryRun = options.dryRun === true;
	let report: AuthorTriggerRepair;
	try {
		const repair = dryRun ? planAuthorTriggerRepair : repairAuthorTriggers;
		report = repair(resolveDbOpt(options));
	} catch (error) {
		reportFailure(options, error instanceof Error ? error.message : String(error));
		return;
	}
	if (report.upgradeError !== undefined) process.exitCode = 1;
	if (options.json) {
		console.log(JSON.stringify({ dryRun, ...report, ...upgradeFailure(report) }));
		return;
	}
	p.intro("codemem maintenance database repair-triggers");
	printReport(report, { dryRun });
	p.outro(report.path);
}

/** The error fields a failed run has under `--json`, beside the counts of what was repaired. */
function upgradeFailure({ upgradeError }: AuthorTriggerRepair) {
	if (upgradeError === undefined) return {};
	return { error: "trigger_repair_upgrade_failed", message: upgradeFailedMessage(upgradeError) };
}

const upgradeFailedMessage = (reason: string) =>
	`The triggers were repaired, but the upgrade then failed: ${reason}`;

function reportFailure(options: RepairOptions, reason: string): void {
	const message = `The repair failed and nothing changed: ${reason}`;
	if (options.json) {
		emitJsonError("trigger_repair_failed", message);
		return;
	}
	p.log.error(message);
	process.exitCode = 1;
}

function printReport(report: AuthorTriggerRepair, { dryRun }: { dryRun: boolean }): void {
	if (report.nothingToRepair) {
		p.log.success("Nothing to repair.");
		return;
	}
	const { confirmations, evidence, statements } = report;
	const lost = [
		...[confirmations, evidence, statements].flatMap((records) => records.missingTriggers),
		...report.otherTablesCreated,
		...report.otherTriggers,
	];
	if (lost.length > 0) p.log.warn(`Missing: ${lost.join(", ")}`);
	const counts = ({ before, after, tableMissing }: AuthorTriggerRepair["evidence"]) => {
		const note = tableMissing ? " (its table was missing)" : "";
		if (dryRun) return `${before} now, ${after} after the repair${note}`;
		return `${before} before, ${after} after${note}`;
	};
	p.log.info(`Device confirmations: ${counts(confirmations)}`);
	p.log.info(`Records about received memories: ${counts(evidence)}`);
	p.log.info(`Writers' statements about received memories: ${counts(statements)}`);
	if (confirmations.rebuilt)
		p.log.info("Devices you had confirmed as yours will ask to be confirmed again.");
	if (dryRun) p.log.info("Nothing was changed.");
	else if (report.upgradeError !== undefined)
		p.log.error(upgradeFailedMessage(report.upgradeError));
	else p.log.success("Repaired.");
}
