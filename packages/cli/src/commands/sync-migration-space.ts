import * as p from "@clack/prompts";
import {
	canClaimLocalOrigin,
	cancelExpiredSpaceAttempt,
	claimLocalOrigin,
	filteredOutMembers,
	getCodememConfigPath,
	MemoryStore,
	moveSpaceProject,
	planSpaceProjects,
	readCodememConfigFileForMutation,
	readCoordinatorSyncConfig,
	readSpaceMigrationSelection,
	resolveDbPath,
	type SpaceProjectOutcome,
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

type SpaceOpts = DbOpts & ConfigOpts & JsonOpts;
type ProjectOpts = SpaceOpts & { project?: string; unassigned?: boolean };

class SpaceMigrationError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

function readConfig(opts: ConfigOpts) {
	const config = readCodememConfigFileForMutation(opts.config ?? getCodememConfigPath());
	if (config.status !== "valid" && config.status !== "missing")
		throw new SpaceMigrationError("config_unavailable", "Could not read the Codemem config file.");
	const sync = readCoordinatorSyncConfig(config.status === "valid" ? config.data : {});
	if (!sync.syncSpaceMigrationEnabled)
		throw new SpaceMigrationError(
			"space_migration_off",
			'Space migration is off on this device. Set "sync_space_migration": "on" first.',
		);
	return sync;
}

function openStore(opts: DbOpts) {
	return new MemoryStore(resolveDbPath(resolveDbOpt(opts)), {
		keysDir: process.env.CODEMEM_KEYS_DIR?.trim() || undefined,
	});
}

function spaceLabel(store: MemoryStore, scopeId: string): string {
	return (
		store.db
			.prepare<[string], string>("SELECT label FROM replication_scopes WHERE scope_id = ?")
			.pluck()
			.get(scopeId) || scopeId
	);
}

/** A Space named by its ID or, case-insensitively, by its label. */
function resolveSpace(store: MemoryStore, sync: ReturnType<typeof readConfig>, name: string) {
	const selection = readSpaceMigrationSelection(store.db, sync);
	if (!selection)
		throw new SpaceMigrationError(
			"no_spaces",
			"This device belongs to no older Space on an HTTPS coordinator with one group.",
		);
	const wanted = name.trim().toLowerCase();
	const matches = [...selection.sourceScopeIds].filter(
		(id) => id === name || spaceLabel(store, id).toLowerCase() === wanted,
	);
	if (matches.length !== 1)
		throw new SpaceMigrationError(
			matches.length ? "space_ambiguous" : "space_not_found",
			matches.length
				? `More than one Space is named ${name}. Use its ID.`
				: `This device is not in a Space named ${name}.`,
		);
	return { groupId: selection.groupId, sourceScopeId: matches[0] as string };
}

function spaceMembers(store: MemoryStore, scopeId: string): string[] {
	return store.db
		.prepare<[string], string>(
			"SELECT device_id FROM scope_memberships WHERE scope_id = ? AND status = 'active' ORDER BY device_id",
		)
		.pluck()
		.all(scopeId);
}

function deviceName(store: MemoryStore, deviceId: string): string {
	if (deviceId === store.deviceId) return "this device";
	return (
		store.db
			.prepare<[string], string>("SELECT name FROM sync_peers WHERE peer_device_id = ?")
			.pluck()
			.get(deviceId) || deviceId
	);
}

function projectLabel(projectName: string | null): string {
	return projectName ?? "Unassigned";
}

function selectedProject(opts: ProjectOpts): string | null | undefined {
	if (opts.project !== undefined && opts.unassigned)
		throw new SpaceMigrationError("project_conflict", "Use --project or --unassigned, not both.");
	if (opts.unassigned) return null;
	if (opts.project === undefined) return undefined;
	const name = opts.project.trim().normalize("NFC");
	// An empty name would otherwise mean "every Project" and move more than asked.
	if (!name)
		throw new SpaceMigrationError(
			"project_empty",
			"Give a Project name with --project, or use --unassigned for memories without one.",
		);
	return name;
}

function fail(opts: JsonOpts, error: unknown) {
	const code = error instanceof SpaceMigrationError ? error.code : "space_migration_failed";
	const message =
		error instanceof SpaceMigrationError
			? error.message
			: `Space migration stopped: ${error instanceof Error ? error.message : String(error)}`;
	if (opts.json) emitJsonError(code, message);
	else {
		p.log.error(message);
		process.exitCode = 1;
	}
}

function planSpace(space: string, opts: SpaceOpts) {
	const sync = readConfig(opts);
	const store = openStore(opts);
	try {
		const { sourceScopeId } = resolveSpace(store, sync, space);
		const members = spaceMembers(store, sourceScopeId);
		const projects = planSpaceProjects(store.db, sourceScopeId).map((project) => ({
			...project,
			leftOut: filteredOutMembers(store.db, members, {
				deviceId: store.deviceId,
				projectName: project.projectName,
			}),
		}));
		if (opts.json) {
			process.stdout.write(`${JSON.stringify({ space: sourceScopeId, members, projects })}\n`);
			return;
		}
		p.log.info(
			[
				`${spaceLabel(store, sourceScopeId)}: ${members.map((id) => deviceName(store, id)).join(", ")}`,
				...projects.map(({ projectName, rows, leftOut }) =>
					[
						`  ${projectLabel(projectName)}: ${rows} shared ${rows === 1 ? "memory" : "memories"}`,
						leftOut.length
							? ` (${leftOut.map((id) => deviceName(store, id)).join(", ")} already ${leftOut.length === 1 ? "doesn't" : "don't"} receive it and stays out)`
							: "",
					].join(""),
				),
			].join("\n"),
		);
	} finally {
		store.close();
	}
}

function outcomeText(store: MemoryStore, name: string | null, outcome: SpaceProjectOutcome) {
	const label = projectLabel(name);
	switch (outcome.kind) {
		case "moved": {
			const left = outcome.excluded.map((id) => deviceName(store, id));
			return `${label}: moved. Shared with ${outcome.recipients.map((id) => deviceName(store, id)).join(", ")}.${left.length ? ` ${left.join(", ")} stays out, as before.` : ""}`;
		}
		case "already_moved":
			return `${label}: already moved.`;
		case "waiting_for_devices":
			if (outcome.reason === "rate_limited")
				return `${label}: not moved. The coordinator is limiting requests from this device. Run this again in a few minutes, or cancel with: codemem sync migration cancel.`;
			return `${label}: not moved. Some devices in this Space haven't confirmed. Each must run this Codemem version with "sync_space_migration": "on" and be online. Run this again after they sync, or cancel with: codemem sync migration cancel.`;
		case "refused":
			return `${label}: not moved (${outcome.reason}).`;
	}
}

async function moveSpace(space: string, opts: ProjectOpts) {
	const sync = readConfig(opts);
	const store = openStore(opts);
	try {
		const target = resolveSpace(store, sync, space);
		const only = selectedProject(opts);
		const names =
			only === undefined
				? planSpaceProjects(store.db, target.sourceScopeId).map(({ projectName }) => projectName)
				: [only];
		const results: Array<{ project: string | null; outcome: SpaceProjectOutcome }> = [];
		for (const projectName of names) {
			const outcome = await moveSpaceProject(
				{
					db: store.db,
					dbPath: store.dbPath,
					keysDir: process.env.CODEMEM_KEYS_DIR?.trim() || undefined,
					deviceId: store.deviceId,
					config: sync,
					...target,
				},
				projectName,
			);
			results.push({ project: projectName, outcome });
			if (!opts.json) p.log.info(outcomeText(store, projectName, outcome));
			// A waiting or refused attempt can leave the Space prepared, and the next Project can't
			// start until it ends. Stop so the outcome is reported as it is.
			if (outcome.kind !== "moved" && outcome.kind !== "already_moved") break;
		}
		if (opts.json)
			process.stdout.write(`${JSON.stringify({ space: target.sourceScopeId, results })}\n`);
		if (results.some(({ outcome }) => outcome.kind !== "moved" && outcome.kind !== "already_moved"))
			process.exitCode = 1;
	} finally {
		store.close();
	}
}

async function cancelSpace(space: string, opts: ProjectOpts) {
	const sync = readConfig(opts);
	const store = openStore(opts);
	try {
		const target = resolveSpace(store, sync, space);
		const projectName = selectedProject(opts);
		if (projectName === undefined)
			throw new SpaceMigrationError(
				"project_required",
				"Name the Project with --project or --unassigned.",
			);
		const cancelled = await cancelExpiredSpaceAttempt(
			{
				db: store.db,
				dbPath: store.dbPath,
				keysDir: process.env.CODEMEM_KEYS_DIR?.trim() || undefined,
				deviceId: store.deviceId,
				config: sync,
				...target,
			},
			projectName,
		);
		if (opts.json) process.stdout.write(`${JSON.stringify({ cancelled })}\n`);
		else
			p.log.info(
				cancelled
					? `${projectLabel(projectName)}: cancelled. The Space syncs normally again.`
					: `${projectLabel(projectName)}: nothing to cancel yet. A move can be cancelled 10 minutes after it starts.`,
			);
	} finally {
		store.close();
	}
}

type RefileOpts = SpaceOpts & { from: string; to: string };

/**
 * Before a move, file one Project's memories in the Space where its other memories live. Only
 * memories this device wrote can change Space. Copies another device wrote stay until that
 * device refiles them.
 */
/** Refiles the rows this device wrote. Rows other devices wrote are skipped for them to refile. */
function refileOwnRows(
	store: MemoryStore,
	rows: Array<{ id: number; origin: string | null }>,
	to: string,
): { refiled: number; skipped: number[] } {
	let refiled = 0;
	const skipped: number[] = [];
	for (const row of rows) {
		// Another device keeps sending its own copies under the old Space, so only it can refile them.
		if (row.origin !== store.deviceId && !canClaimLocalOrigin(store.db, row.id)) {
			skipped.push(row.id);
			continue;
		}
		try {
			// A memory written before sync setup gets this device as its origin in the same write,
			// so its copies in the new Space name the device that can later clean them up.
			store.db.transaction(() => {
				claimLocalOrigin(store.db, row.id, store.deviceId);
				store.reassignMemoryScope(row.id, to);
			})();
			refiled++;
		} catch (error) {
			if (!(error instanceof Error) || error.message !== "memory not owned by this device")
				throw error;
			skipped.push(row.id);
		}
	}
	return { refiled, skipped };
}

function refileProject(project: string, opts: RefileOpts) {
	const sync = readConfig(opts);
	const store = openStore(opts);
	try {
		const from = resolveSpace(store, sync, opts.from).sourceScopeId;
		const to = resolveSpace(store, sync, opts.to).sourceScopeId;
		const name = project.trim().normalize("NFC");
		const rows = store.db
			.prepare<[string], { id: number; name: string | null; origin: string | null }>(
				`SELECT m.id, COALESCE(m.project, s.project) AS name, m.origin_device_id AS origin
				FROM memory_items m JOIN sessions s ON s.id = m.session_id
				WHERE m.scope_id = ? AND m.active = 1 AND m.deleted_at IS NULL`,
			)
			.all(from)
			.filter((row) => row.name?.trim().normalize("NFC") === name);
		const { refiled, skipped } = refileOwnRows(store, rows, to);
		if (opts.json)
			process.stdout.write(`${JSON.stringify({ project: name, from, to, refiled, skipped })}\n`);
		else
			p.log.info(
				`${name}: ${refiled} ${refiled === 1 ? "memory" : "memories"} moved from ${spaceLabel(store, from)} to ${spaceLabel(store, to)}.${skipped.length ? ` ${skipped.length} written on other devices stay until those devices refile them.` : ""}`,
			);
	} finally {
		store.close();
	}
}

/** Commander calls an action with its argument, the parsed options, then the command. */
function withErrors<T extends JsonOpts>(run: (subject: string, opts: T) => unknown) {
	return async (subject: string, opts: T) => {
		try {
			await run(subject, opts);
		} catch (error) {
			fail(opts, error);
		}
	};
}

function command(name: string, description: string) {
	const cmd = new Command(name).configureHelp(helpStyle).description(description);
	addDbOption(cmd);
	addConfigOption(cmd);
	addJsonOption(cmd);
	return cmd;
}

export function buildSpaceMigrationCommands(): Command[] {
	const plan = command("plan", "List a Space's Projects and who each one is shared with")
		.argument("<space>", "Space name or ID")
		.action(withErrors<SpaceOpts>(planSpace));
	const move = command("move", "Move a Space's Projects into Projects with the same people")
		.argument("<space>", "Space name or ID")
		.option("--project <name>", "move only this Project")
		.option("--unassigned", "move only memories without a Project")
		.action(withErrors<ProjectOpts>(moveSpace));
	const cancel = command("cancel", "End a move that some devices didn't confirm in time")
		.argument("<space>", "Space name or ID")
		.option("--project <name>", "the Project whose move to cancel")
		.option("--unassigned", "the move of memories without a Project")
		.action(withErrors<ProjectOpts>(cancelSpace));
	const refile = command("refile", "Move one Project's memories to another Space before a move")
		.argument("<project>", "Project name")
		.requiredOption("--from <space>", "Space the memories are in now")
		.requiredOption("--to <space>", "Space they belong in")
		.action(withErrors<RefileOpts>(refileProject));
	return [plan, move, cancel, refile];
}
