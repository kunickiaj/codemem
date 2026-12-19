import * as p from "@clack/prompts";
import {
	applyProjectRelabel,
	MemoryStore,
	type ProjectRelabelPlan,
	planProjectRelabel,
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

type RelabelOpts = DbOpts & ConfigOpts & JsonOpts & { apply?: boolean };

const SKIP_REASONS = {
	named_on_purpose: "the name did not come from the folder the session ran in",
	space_move: "a Space move depends on the name",
} as const;

function label(name: string | null): string {
	return name ?? "(no Project)";
}

function printPlan(plan: ProjectRelabelPlan, applied: boolean): void {
	p.intro("codemem maintenance project relabel");
	if (!plan.changes.length) p.log.info("No stored Projects need a new name.");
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
	p.outro(applied ? "done" : "Pass --apply to rename");
}

function toJson(plan: ProjectRelabelPlan, applied: boolean) {
	return {
		applied,
		changes: plan.changes,
		skipped: plan.skipped,
	};
}

function runProjectRelabel(opts: RelabelOpts): void {
	let store: MemoryStore | null = null;
	// Eligibility depends on whether a coordinator is configured, so read the service's config.
	if (opts.config) process.env.CODEMEM_CONFIG = opts.config;
	try {
		store = new MemoryStore(resolveDbPath(resolveDbOpt(opts)));
		const applied = Boolean(opts.apply);
		const plan = applied ? applyProjectRelabel(store) : planProjectRelabel(store);
		if (opts.json) console.log(JSON.stringify(toJson(plan, applied), null, 2));
		else printPlan(plan, applied);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (opts.json) emitJsonError("project_relabel_failed", message);
		else {
			p.log.error(message);
			process.exitCode = 1;
		}
	} finally {
		store?.close();
	}
}

export function createProjectRelabelCommand(): Command {
	const cmd = new Command("relabel")
		.configureHelp(helpStyle)
		.description("Rename stored Projects that stay on this device to their Git remote's name")
		.option("--apply", "apply changes (default is dry-run)");
	addDbOption(cmd);
	addConfigOption(cmd);
	addJsonOption(cmd);
	return cmd.action(runProjectRelabel);
}
