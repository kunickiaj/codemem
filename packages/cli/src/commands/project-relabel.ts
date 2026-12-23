import * as p from "@clack/prompts";
import {
	type Database,
	type ProjectRelabelPlan,
	planProjectRelabel,
	tableExists,
} from "@codemem/core";
import { Command } from "commander";
import { helpStyle } from "../help-style.js";
import {
	finishProjectPreview,
	PROJECT_APPLY_HELP,
	type ProjectChangeRefusal,
	projectChangeRefusal,
	readProjectStore,
} from "../project-changes.js";
import {
	addConfigOption,
	addDbOption,
	addJsonOption,
	type ConfigOpts,
	type DbOpts,
	emitJsonError,
	type JsonOpts,
} from "../shared-options.js";

type RelabelOpts = DbOpts & ConfigOpts & JsonOpts & { apply?: boolean };

const SKIP_REASONS = {
	named_on_purpose: "the name did not come from the folder the session ran in",
	space_move: "a Space move depends on the name",
} as const;

function label(name: string | null): string {
	return name ?? "(no Project)";
}

function printPlan(plan: ProjectRelabelPlan, refusal: ProjectChangeRefusal | null): void {
	p.intro("codemem maintenance project relabel");
	for (const change of plan.changes) {
		p.log.message(
			`${label(change.from)} → ${change.to}: ${change.memoryCount.toLocaleString()} memories`,
		);
	}
	for (const skip of plan.skipped) {
		p.log.message(
			`Kept ${label(skip.from)} (${skip.memoryCount.toLocaleString()} memories, remote names ${skip.to}): ${SKIP_REASONS[skip.reason]}.`,
		);
	}
	finishProjectPreview(refusal);
}

/** The device a store runs as, read as MemoryStore does but without opening one. */
function storedDeviceId(db: Database): string {
	const configured = process.env.CODEMEM_DEVICE_ID?.trim();
	if (configured) return configured;
	if (!tableExists(db, "sync_device")) return "local";
	const enrolled = db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get();
	return typeof enrolled === "string" ? enrolled : "local";
}

function reportFailure(opts: RelabelOpts, error: string, message: string): void {
	if (opts.json) {
		emitJsonError(error, message);
		return;
	}
	p.log.error(message);
	process.exitCode = 1;
}

function runProjectRelabel(opts: RelabelOpts): void {
	// Eligibility depends on whether a coordinator is configured, so read the service's config.
	if (opts.config) process.env.CODEMEM_CONFIG = opts.config;
	try {
		const plan = readProjectStore(opts, (db) =>
			planProjectRelabel({ db, deviceId: storedDeviceId(db) }),
		);
		const refusal = projectChangeRefusal(
			"rename Projects to their Git remote's name",
			plan.changes.length > 0,
		);
		if (opts.apply && refusal) {
			reportFailure(opts, refusal.error, refusal.message);
			return;
		}
		if (!opts.json) {
			printPlan(plan, refusal);
			return;
		}
		const { changes, skipped } = plan;
		const applied = Boolean(opts.apply);
		console.log(JSON.stringify({ applied, changes, skipped, refusal }, null, 2));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		reportFailure(opts, "project_relabel_failed", message);
	}
}

export function createProjectRelabelCommand(): Command {
	const cmd = new Command("relabel")
		.configureHelp(helpStyle)
		.description("Preview renaming Projects that stay on this device to their Git remote's name")
		.option("--apply", PROJECT_APPLY_HELP);
	addDbOption(cmd);
	addConfigOption(cmd);
	addJsonOption(cmd);
	return cmd.action(runProjectRelabel);
}
