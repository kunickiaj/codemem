import type { Database } from "better-sqlite3";
import type { AttestationOptions } from "./coordinator-free-attestation.js";
import { coordinatorFreeOpen, explicitlyPaired } from "./coordinator-free-lane.js";
import { deviceHasCoordinatorHistory } from "./coordinator-history.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import type { CheckedReadContext } from "./filters.js";
import { importedOrRecoveredCopy } from "./imported-copy.js";
import { inOneSnapshot } from "./memory-reads.js";
import { type CopyProjects, copyProjectsConflict } from "./project-space-send.js";
import { shownSessionSql } from "./session-reads.js";
import {
	DEFAULT_SYNC_SCOPE_ID,
	effectiveSyncProjectFilters,
	syncCopyAllowedByFilters,
} from "./sync-replication.js";

/*
 * ADR 0009 Decision 9: configuring a coordinator closes sync without a coordinator, so devices
 * paired with `sync pair` stop receiving this device's shared Local only memories. This preview
 * lists those devices and what each one stops receiving, so the owner can decide before joining.
 */

export interface PairedDeliveryLossProject {
	/** The Project name memories carry, or null for memories written without one. */
	project: string | null;
	memories: number;
}

export interface PairedDeliveryLoss {
	device_id: string;
	name: string | null;
	/** This device's shared Local only memories the paired device may receive today. */
	memories: number;
	projects: PairedDeliveryLossProject[];
}

export interface CoordinatorJoinPairedPreview {
	paired_devices: PairedDeliveryLoss[];
}

export interface CoordinatorJoinPairedPreviewInput {
	localDeviceId: string;
	/** The codemem config the join would change, before the change. */
	config: Record<string, unknown>;
	attestation?: AttestationOptions;
	/** What this device may read. A session with an unreadable memory doesn't name its Project. */
	readContext: () => CheckedReadContext;
}

function pairedDevices(db: Database): Array<{ device_id: string; name: string | null }> {
	const rows = db
		.prepare("SELECT peer_device_id, name FROM sync_peers ORDER BY name, peer_device_id")
		.all() as Array<{ peer_device_id: string; name: string | null }>;
	return rows
		.filter(
			(row) =>
				explicitlyPaired(db, row.peer_device_id) &&
				!deviceHasCoordinatorHistory(db, row.peer_device_id),
		)
		.map((row) => ({ device_id: row.peer_device_id, name: row.name?.trim() || null }));
}

interface LocalOnlyProjectRow extends CopyProjects {
	/** Whether the session may name its Project here. The filters read its name either way. */
	session_shown: number;
}

type LocalOnlyRow = LocalOnlyProjectRow & {
	origin_source: string | null;
	metadata_json: string | null;
};

/**
 * Live memories the lane carries, by the Projects their session and they themselves name: this
 * device's own, shared, in Local only, neither imported nor recovered, and the only copy of their
 * key. Sync sends a memory whose session names another Project to no device, so those are left
 * out.
 */
function localOnlyProjects(
	db: Database,
	{ localDeviceId, readContext }: CoordinatorJoinPairedPreviewInput,
): LocalOnlyProjectRow[] {
	const shown = shownSessionSql(readContext(), "session.id");
	const rows = db
		.prepare(`SELECT session.project AS session_project, memory.project AS memory_project,
				(${shown.sql}) AS session_shown,
				memory.origin_source, memory.metadata_json
			FROM memory_items AS memory JOIN sessions AS session ON session.id = memory.session_id
			WHERE memory.scope_id = ? AND memory.origin_device_id = ? AND memory.visibility = 'shared'
			AND memory.active = 1 AND memory.deleted_at IS NULL AND memory.import_key IS NOT NULL
			AND (SELECT COUNT(*) FROM memory_items AS copy WHERE copy.import_key = memory.import_key) = 1`)
		.all(...shown.params, DEFAULT_SYNC_SCOPE_ID, localDeviceId) as LocalOnlyRow[];
	return rows.filter((row) => !importedOrRecoveredCopy(row) && !copyProjectsConflict(row));
}

/** Counts by the Project shown for a memory: its session's, or its own when that names none. */
function countByProject(rows: readonly LocalOnlyProjectRow[]): PairedDeliveryLossProject[] {
	const counts = new Map<string | null, number>();
	for (const row of rows) {
		const session = row.session_shown ? row.session_project?.trim() : null;
		const project = session || row.memory_project?.trim() || null;
		counts.set(project, (counts.get(project) ?? 0) + 1);
	}
	return [...counts]
		.map(([project, memories]) => ({ project, memories }))
		.sort((a, b) => ((a.project ?? "") < (b.project ?? "") ? -1 : 1));
}

/**
 * The paired devices that stop receiving this device's shared Local only memories once it joins
 * a coordinator, each with the Projects its Project filters let through today. Empty when sync
 * without a coordinator is already closed for this store. Reads only.
 */
export function coordinatorJoinPairedPreview(
	db: Database,
	input: CoordinatorJoinPairedPreviewInput,
): CoordinatorJoinPairedPreview {
	const open = coordinatorFreeOpen(db, {
		config: readCoordinatorSyncConfig(input.config),
		attestation: input.attestation,
	});
	if (!open) return { paired_devices: [] };
	const devices = pairedDevices(db);
	if (devices.length === 0) return { paired_devices: [] };
	const projects = inOneSnapshot(db, () => localOnlyProjects(db, input));
	return {
		paired_devices: devices.map((device) => {
			const filters = effectiveSyncProjectFilters(db, device.device_id, input.config);
			const allowed = countByProject(
				projects.filter((entry) => syncCopyAllowedByFilters(entry, filters)),
			);
			const memories = allowed.reduce((sum, entry) => sum + entry.memories, 0);
			return { ...device, memories, projects: allowed };
		}),
	};
}
