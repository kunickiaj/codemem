import type { Database } from "better-sqlite3";
import { normalizeProjectLabel } from "./project-label.js";
import { LEGACY_SHARED_REVIEW_SCOPE_ID, LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import { resolveVisibleScopeIds, type ScopeVisibilityOptions } from "./scope-visibility.js";
import { deviceCoordinatorConfigured, spaceDisplayLabel } from "./space-display-label.js";

const NO_PROJECT = "No Project";

interface ProjectLabel {
	id: string;
	label: string;
}

interface SpaceProject extends ProjectLabel {
	memoryCount: number;
}

interface SpaceDevice {
	id: string;
	name: string;
	thisDevice: boolean;
}

interface Space extends ProjectLabel {
	devices: readonly SpaceDevice[];
	projects: readonly SpaceProject[];
}

interface SpacePlacementPanel {
	spaces: readonly Space[];
	/** The name users see for the device-local Space, which holds `localProjects`. */
	localLabel: string;
	localProjects: readonly SpaceProject[];
	reviewProjects: readonly ProjectLabel[];
}

interface SpaceRow {
	scope_id: string;
	label: string;
}

interface ProjectCountRow {
	scope_id: string;
	project: string | null;
	count: number;
}

interface DeviceRow {
	scope_id: string;
	device_id: string;
	name: string | null;
}

function readSpaces(db: Database, visible: readonly string[]): SpaceRow[] {
	// ADR 0008 keeps the known coordinator Spaces, including the old default.
	// Managed Project scopes and per-device personal scopes are not Spaces.
	return db
		.prepare<[string, string, string], SpaceRow>(
			`SELECT scope_id, label
			FROM replication_scopes
			WHERE scope_id IN (SELECT value FROM json_each(?))
			  AND authority_type = 'coordinator' AND status = 'active'
			  AND kind IN ('user', 'team', 'team_default', 'org', 'client')
			  AND scope_id NOT IN ('', ?, ?)
			  AND scope_id NOT LIKE 'personal:%' AND scope_id NOT LIKE 'managed-project:%'
			ORDER BY label COLLATE NOCASE, scope_id`,
		)
		.all(JSON.stringify(visible), LOCAL_DEFAULT_SCOPE_ID, LEGACY_SHARED_REVIEW_SCOPE_ID);
}

function readProjectCounts(
	db: Database,
	scopeIds: readonly string[],
	{ sharedOnly }: { sharedOnly: boolean },
): ProjectCountRow[] {
	return db
		.prepare<[string, number], ProjectCountRow>(
			`SELECT m.scope_id, COALESCE(m.project, s.project) AS project, COUNT(*) AS count
			FROM memory_items m LEFT JOIN sessions s ON s.id = m.session_id
			WHERE m.scope_id IN (SELECT value FROM json_each(?))
			  AND m.active = 1 AND m.deleted_at IS NULL
			  AND (? = 0 OR m.visibility = 'shared')
			GROUP BY m.scope_id, COALESCE(m.project, s.project)`,
		)
		.all(JSON.stringify(scopeIds), sharedOnly ? 1 : 0);
}

function readDevices(db: Database, scopeIds: readonly string[]): DeviceRow[] {
	return db
		.prepare<[string], DeviceRow>(
			`SELECT m.scope_id, m.device_id,
			  COALESCE(NULLIF(TRIM(p.name), ''), NULLIF(TRIM(d.display_name), '')) AS name
			FROM scope_memberships m
			LEFT JOIN sync_peers p ON p.peer_device_id = m.device_id
			LEFT JOIN identity_devices d ON d.device_id = m.device_id AND d.status = 'active'
			WHERE m.scope_id IN (SELECT value FROM json_each(?)) AND m.status = 'active'
			GROUP BY m.scope_id, m.device_id`,
		)
		.all(JSON.stringify(scopeIds));
}

/** Merge rows whose Project names normalize to the same label, sorted by label. */
function projectsFrom(rows: readonly ProjectCountRow[]): Map<string, SpaceProject[]> {
	const counts = new Map<string, Map<string, number>>();
	for (const row of rows) {
		const label = normalizeProjectLabel(row.project) ?? NO_PROJECT;
		const byLabel = counts.get(row.scope_id) ?? new Map<string, number>();
		byLabel.set(label, (byLabel.get(label) ?? 0) + row.count);
		counts.set(row.scope_id, byLabel);
	}
	const result = new Map<string, SpaceProject[]>();
	for (const [scopeId, byLabel] of counts) {
		const projects = [...byLabel]
			.map(([label, memoryCount]) => ({ id: label, label, memoryCount }))
			.sort((a, b) => a.label.localeCompare(b.label));
		result.set(scopeId, projects);
	}
	return result;
}

function devicesFrom(rows: readonly DeviceRow[], selfId: string): Map<string, SpaceDevice[]> {
	const result = new Map<string, SpaceDevice[]>();
	for (const row of rows) {
		const thisDevice = row.device_id === selfId;
		const name = thisDevice ? "This device" : (row.name ?? `Device ${row.device_id.slice(0, 8)}`);
		const devices = result.get(row.scope_id) ?? [];
		devices.push({ id: row.device_id, name, thisDevice });
		result.set(row.scope_id, devices);
	}
	for (const devices of result.values()) {
		devices.sort(
			(a, b) => Number(b.thisDevice) - Number(a.thisDevice) || a.name.localeCompare(b.name),
		);
	}
	return result;
}

function splitProjects(projectsBySpace: ReadonlyMap<string, SpaceProject[]>): ProjectLabel[] {
	const spacesPerLabel = new Map<string, number>();
	for (const projects of projectsBySpace.values()) {
		for (const { label } of projects) {
			if (label !== NO_PROJECT) spacesPerLabel.set(label, (spacesPerLabel.get(label) ?? 0) + 1);
		}
	}
	return [...spacesPerLabel]
		.filter(([, spaces]) => spaces > 1)
		.map(([label]) => ({ id: label, label }))
		.sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * The Spaces this device belongs to, with their member devices and the shared
 * memories in each by Project, plus the Projects in the device-local Space.
 */
export function readSpacePlacementPanel(
	db: Database,
	runtime: { deviceId: string } & ScopeVisibilityOptions,
): SpacePlacementPanel {
	const coordinatorConfigured = deviceCoordinatorConfigured();
	return db
		.transaction(() => {
			const visible = resolveVisibleScopeIds(db, runtime.deviceId, runtime);
			const spaces = readSpaces(db, visible);
			const scopeIds = spaces.map(({ scope_id }) => scope_id);
			const projects = projectsFrom(readProjectCounts(db, scopeIds, { sharedOnly: true }));
			const devices = devicesFrom(readDevices(db, scopeIds), runtime.deviceId);
			// Without a coordinator, paired devices receive only the shared memories, so those are
			// what the card counts. With one, every memory in the Space stays on this device.
			const local = projectsFrom(
				readProjectCounts(db, [LOCAL_DEFAULT_SCOPE_ID], { sharedOnly: !coordinatorConfigured }),
			);
			return {
				spaces: spaces.map((row) => ({
					id: row.scope_id,
					label: row.label.trim() || "Unnamed Space",
					devices: devices.get(row.scope_id) ?? [],
					projects: projects.get(row.scope_id) ?? [],
				})),
				localLabel: spaceDisplayLabel(
					{ scopeId: LOCAL_DEFAULT_SCOPE_ID, label: "" },
					{ coordinatorConfigured },
				),
				localProjects: local.get(LOCAL_DEFAULT_SCOPE_ID) ?? [],
				reviewProjects: splitProjects(projects),
			};
		})
		.deferred();
}
