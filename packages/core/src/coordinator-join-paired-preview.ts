import type { Database } from "better-sqlite3";
import {
	type AttestationOptions,
	readCoordinatorFreeStatus,
} from "./coordinator-free-attestation.js";
import { coordinatorConfigured, explicitlyPaired } from "./coordinator-free-lane.js";
import { deviceHasCoordinatorHistory } from "./coordinator-history.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { type CopyProjects, copyProjectsConflict } from "./project-space-send.js";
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
}

/** Sync without a coordinator still runs for this store: no coordinator, and never managed. */
function coordinatorFreeOpen(db: Database, input: CoordinatorJoinPairedPreviewInput): boolean {
	if (coordinatorConfigured(readCoordinatorSyncConfig(input.config))) return false;
	const status = readCoordinatorFreeStatus(db, input.attestation);
	// A never-attested store is attested on its first sync without a coordinator, so its
	// paired devices would receive these memories.
	return status === "standalone" || status === "unattested";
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
	memories: number;
}

/**
 * Live memories the lane carries, by the Projects their session and they themselves name: this
 * device's own, shared, in Local only, and the only copy of their key. Sync sends a memory whose
 * session names another Project to no device, so those are left out.
 */
function localOnlyProjects(db: Database, localDeviceId: string): LocalOnlyProjectRow[] {
	const rows = db
		.prepare(`SELECT session.project AS session_project, memory.project AS memory_project,
				COUNT(*) AS memories
			FROM memory_items AS memory JOIN sessions AS session ON session.id = memory.session_id
			WHERE memory.scope_id = ? AND memory.origin_device_id = ? AND memory.visibility = 'shared'
			AND memory.active = 1 AND memory.deleted_at IS NULL AND memory.import_key IS NOT NULL
			AND (SELECT COUNT(*) FROM memory_items AS copy WHERE copy.import_key = memory.import_key) = 1
			GROUP BY 1, 2`)
		.all(DEFAULT_SYNC_SCOPE_ID, localDeviceId) as LocalOnlyProjectRow[];
	return rows.filter((row) => !copyProjectsConflict(row));
}

/** Counts by the Project shown for a memory: its session's, or its own when that names none. */
function countByProject(rows: readonly LocalOnlyProjectRow[]): PairedDeliveryLossProject[] {
	const counts = new Map<string | null, number>();
	for (const row of rows) {
		const project = row.session_project?.trim() || row.memory_project?.trim() || null;
		counts.set(project, (counts.get(project) ?? 0) + row.memories);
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
	if (!coordinatorFreeOpen(db, input)) return { paired_devices: [] };
	const devices = pairedDevices(db);
	if (devices.length === 0) return { paired_devices: [] };
	const projects = localOnlyProjects(db, input.localDeviceId);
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
