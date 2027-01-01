import { setTimeout } from "node:timers/promises";
import type { CoordinatorSyncConfig } from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import { lastChangedHere } from "./project-scope-resume.js";
import {
	type CopyProjects,
	copyProjectNames,
	loadProjectSpaceRules,
} from "./project-space-send.js";
import { recordReplicationOp } from "./sync-replication.js";

/*
 * The Projects whose changes a page passed over because the records didn't put them in the Space.
 * When a record does, this device writes its memories of the Project to its log again, because
 * readers are past the old entries. Nothing outside tests calls this yet.
 */

/** After this long a step ends with what it has written. */
export const PASSED_STEP_MS = 200;
/** Memories that one query reads. */
const BATCH = 100;

/** Call before a reply with a position past these Projects' changes goes out. */
export function notePassedProjects(
	db: Database,
	scopeId: string,
	projects: ReadonlySet<string>,
): void {
	if (!projects.size) return;
	const listed = db.prepare(
		"SELECT 1 FROM passed_projects WHERE scope_id = ? AND project = ? AND written_through = 0",
	);
	const missing = [...projects].filter((project) => !listed.get(scopeId, project));
	if (!missing.length) return;
	// One that was being written again starts over: what was passed now may lie behind it.
	const note = db.prepare(`INSERT INTO passed_projects (scope_id, project) VALUES (?, ?)
		ON CONFLICT (scope_id, project) DO UPDATE SET written_through = 0`);
	db.transaction(() => {
		for (const project of missing) note.run(scopeId, project);
	}).immediate();
}

interface PassedProject {
	scope_id: string;
	project: string;
}

interface StoredMemory extends CopyProjects {
	id: number;
	metadata_json: string | null;
	origin_device_id: string | null;
}

export interface WriteAgainOptions {
	config?: CoordinatorSyncConfig;
	/** A clock in milliseconds, for the time limit. */
	now?: () => number;
}

/**
 * One step for one listed Project that the confirmed records now put in its Space: writes live
 * memories that this device wrote to the log again, as new entries with the same revision. The
 * entries and how far it got are stored together. `more` says that another step has work.
 */
export function writePassedProjectsAgain(
	db: Database,
	{ config, now = () => performance.now() }: WriteAgainOptions = {},
): { written: number; more: boolean } {
	const rules = loadProjectSpaceRules(db, config);
	const deviceId = rules?.confirmed ? rules.localDeviceId : null;
	const nothing = { written: 0, more: false };
	if (!rules || !deviceId) return nothing;
	const due = (
		db.prepare("SELECT scope_id, project FROM passed_projects").all() as PassedProject[]
	).filter((row) => rules.recordFor(row.project)?.scopeId === row.scope_id);
	const [first] = due;
	if (!first) return nothing;
	return db
		.transaction(() => {
			const { written, done } = writeStep(db, first, deviceId, now);
			return { written, more: !done || due.length > 1 };
		})
		.immediate();
}

function writeStep(
	db: Database,
	{ scope_id: scopeId, project }: PassedProject,
	deviceId: string,
	now: () => number,
): { written: number; done: boolean } {
	const deadline = now() + PASSED_STEP_MS;
	const through = db
		.prepare("SELECT written_through FROM passed_projects WHERE scope_id = ? AND project = ?")
		.pluck()
		.get(scopeId, project) as number | undefined;
	// Another process finished it.
	if (through === undefined) return { written: 0, done: true };
	const live = db.prepare(
		`SELECT m.id, m.metadata_json, m.origin_device_id, m.project AS memory_project,
			s.project AS session_project
		 FROM memory_items m LEFT JOIN sessions s ON s.id = m.session_id
		 WHERE m.scope_id = ? AND m.id > ? AND m.active = 1 AND m.deleted_at IS NULL
		 ORDER BY m.id LIMIT ${BATCH}`,
	);
	let after = through;
	let written = 0;
	for (;;) {
		const batch = live.all(scopeId, after) as StoredMemory[];
		if (!batch.length) break;
		for (const memory of batch) {
			// The names are compared as the sending decision reads them.
			if (copyProjectNames(memory).includes(project) && lastChangedHere(memory, deviceId)) {
				recordReplicationOp(db, { memoryId: memory.id, opType: "upsert", deviceId });
				written++;
			}
			after = memory.id;
			if (now() < deadline) continue;
			db.prepare(
				"UPDATE passed_projects SET written_through = ? WHERE scope_id = ? AND project = ?",
			).run(after, scopeId, project);
			return { written, done: false };
		}
	}
	db.prepare("DELETE FROM passed_projects WHERE scope_id = ? AND project = ?").run(
		scopeId,
		project,
	);
	return { written, done: true };
}

/** How long other work has between two steps. */
const PASSED_PAUSE_MS = 50;

/**
 * Writes again for every listed Project that is due, one step at a time, so that other work on the
 * thread goes on. Nothing outside tests calls this yet.
 */
export async function writeAllPassedProjectsAgain(
	db: Database,
	{ config, signal }: { config?: CoordinatorSyncConfig; signal?: AbortSignal } = {},
): Promise<number> {
	let total = 0;
	for (;;) {
		if (signal?.aborted) return total;
		const { written, more } = writePassedProjectsAgain(db, { config });
		total += written;
		if (!more) return total;
		await setTimeout(PASSED_PAUSE_MS);
	}
}
