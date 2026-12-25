/*
 * How each reader resolves the same Project filters for a paired device.
 *
 * This device's own settings hold filters for every pairing, and a pairing can hold its own.
 * Sync resolves them to decide what is sent, the Sharing review to say what will be sent, and
 * the device's settings to show its filter. Each has its own reader. These tests ask all three
 * about the same filters, disagreements included, so moving them onto one reader shows every
 * answer that would change. The reader that checks a second inviter is pinned beside the rest
 * of its tests, in `share-provisioning.test.ts`.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, syncProjectAllowed, syncProjectAllowedByFilters } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncCopyContentAllowed } from "../../core/src/sync-replication.js";
import { syncRoutes } from "./routes/sync.js";

const PEER = "filter-peer";
const NOW = "2026-12-20T00:00:00.000Z";
const PROJECTS = ["garden", "orchard"];

interface Filters {
	/** This device's settings file. */
	device?: { include?: string[]; exclude?: string[] };
	/** The environment variables that replace those settings. */
	environment?: { include?: string; exclude?: string };
	/** The pairing's own lists as stored. A missing list is not set. */
	pairing?: { include?: string; exclude?: string };
}

let directory: string;
let store: MemoryStore;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-delivery-gate-filters-"));
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	store = new MemoryStore(join(directory, "store.sqlite"));
});
afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

function arrange({ device = {}, environment = {}, pairing = {} }: Filters): void {
	writeFileSync(
		join(directory, "config.json"),
		JSON.stringify({
			sync_projects_include: device.include,
			sync_projects_exclude: device.exclude,
		}),
	);
	vi.stubEnv("CODEMEM_SYNC_PROJECTS_INCLUDE", environment.include);
	vi.stubEnv("CODEMEM_SYNC_PROJECTS_EXCLUDE", environment.exclude);
	const { db } = store;
	db.prepare(
		`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
		 VALUES ('filter-person', 'Person', 0, 'active', ?, ?)`,
	).run(NOW, NOW);
	db.prepare(
		`INSERT INTO sync_peers(peer_device_id, name, actor_id, projects_include_json,
			projects_exclude_json, created_at) VALUES (?, 'Laptop', 'filter-person', ?, ?, ?)`,
	).run(PEER, pairing.include ?? null, pairing.exclude ?? null, NOW);
	for (const project of PROJECTS) {
		const session = db
			.prepare("INSERT INTO sessions(started_at, project, tool_version) VALUES (?, ?, 'test')")
			.run(NOW, project).lastInsertRowid;
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, project, visibility, actor_id,
				active, created_at, updated_at) VALUES (?, 'discovery', 'Note', 'Body', ?, 'shared', ?, 1, ?, ?)`,
		).run(session, project, store.actorId, NOW, NOW);
	}
}

const syncAllows = (project: string) => syncProjectAllowed(store.db, project, PEER);

const reviewIncludes = (project: string) =>
	store.sharingReviewSummary(project).some((row) => row.peer_device_id === PEER);

/** The filter the settings page shows for the device, applied as sync would apply it. */
async function shownFilter(): Promise<(project: string) => boolean> {
	const app = syncRoutes(() => store);
	const response = await app.request("/api/sync/peers?includeDiagnostics=1");
	const { items } = (await response.json()) as {
		items: Array<{ project_scope: { effective_include: string[]; effective_exclude: string[] } }>;
	};
	const scope = items[0]?.project_scope;
	if (!scope) throw new Error("The paired device is not listed");
	const filters = { include: scope.effective_include, exclude: scope.effective_exclude };
	return (project) => syncProjectAllowedByFilters(project, filters);
}

const GARDEN = JSON.stringify(["garden"]);
const ORCHARD = JSON.stringify(["orchard"]);

/** Which of the two Projects a reader lets through. */
type Allowed = readonly string[];
const allowedBy = (allows: (project: string) => boolean): Allowed => PROJECTS.filter(allows);

describe("the Projects a paired device may get", () => {
	it.each<[string, Filters, { sync: Allowed; review: Allowed; settings: Allowed }]>([
		["no filter is set", {}, { sync: PROJECTS, review: PROJECTS, settings: PROJECTS }],
		[
			"the device's settings allow one Project",
			{ device: { include: ["garden"] } },
			{ sync: ["garden"], review: ["garden"], settings: ["garden"] },
		],
		[
			"the pairing sets both lists",
			{ device: { exclude: ["garden"] }, pairing: { include: GARDEN, exclude: "[]" } },
			{ sync: ["garden"], review: ["garden"], settings: ["garden"] },
		],
		// For sync, one list on the pairing replaces both of the device's lists.
		[
			"the pairing sets only its allowed Projects",
			{ device: { exclude: ["garden"] }, pairing: { include: GARDEN } },
			{ sync: ["garden"], review: [], settings: ["garden"] },
		],
		[
			"the pairing sets only its blocked Projects",
			{ device: { include: ["garden"] }, pairing: { exclude: GARDEN } },
			{ sync: ["orchard"], review: [], settings: ["orchard"] },
		],
		[
			"the environment replaces the device's settings",
			{ device: { include: ["garden"] }, environment: { include: "orchard" } },
			{ sync: ["orchard"], review: ["garden"], settings: ["orchard"] },
		],
		[
			"an empty environment variable clears the device's settings",
			{ device: { include: ["garden"] }, environment: { include: "" } },
			{ sync: PROJECTS, review: ["garden"], settings: ["garden"] },
		],
		[
			"the pairing blocks one Project and the environment another",
			{ environment: { exclude: "garden" }, pairing: { exclude: ORCHARD } },
			{ sync: ["garden"], review: ["garden"], settings: ["garden"] },
		],
		[
			"the pairing's list cannot be read",
			{ device: { include: ["garden"] }, pairing: { include: "not a list" } },
			{ sync: PROJECTS, review: PROJECTS, settings: PROJECTS },
		],
	])("when %s", async (_label, filters, expected) => {
		arrange(filters);
		const shown = await shownFilter();

		expect({
			sync: allowedBy(syncAllows),
			review: allowedBy(reviewIncludes),
			settings: allowedBy(shown),
		}).toEqual(expected);
	});
});

describe("a memory that names its Project while its session names none", () => {
	it.each<[string, Filters["pairing"], number]>([
		["no filter is set", {}, 1],
		["the pairing blocks its Project", { exclude: GARDEN }, 0],
		["the pairing blocks another Project", { exclude: ORCHARD }, 1],
		// Sync goes by the session here, which names none of the allowed Projects.
		["the pairing allows only its Project", { include: GARDEN }, 0],
	])("is in the Sharing review only if sync sends it, when %s", (_label, pairing, count) => {
		arrange({ pairing });
		const { db } = store;
		db.prepare("DELETE FROM memory_items WHERE project = 'orchard'").run();
		db.prepare("UPDATE sessions SET project = NULL WHERE project = 'garden'").run();

		const projects = { memory_project: "garden", session_project: null };
		expect(syncCopyContentAllowed(db, projects, PEER)).toBe(count === 1);
		for (const selected of [null, "garden"]) {
			const [row] = store.sharingReviewSummary(selected);
			expect(row?.shareable_count ?? 0).toBe(count);
		}
		expect(store.sharingReviewSummary("orchard")).toEqual([]);
	});
});

describe("a memory that names another Project than its session", () => {
	it("is not counted in the Sharing review, since sync sends it to no device", () => {
		arrange({});
		store.db.prepare("UPDATE memory_items SET project = 'orchard' WHERE project = 'garden'").run();

		expect(reviewIncludes("garden")).toBe(false);
		expect(store.sharingReviewSummary()).toEqual([expect.objectContaining({ total_count: 1 })]);
	});

	it("is not counted as private either", () => {
		arrange({});
		store.db.prepare("UPDATE memory_items SET visibility = 'private'").run();
		store.db.prepare("UPDATE memory_items SET project = 'orchard' WHERE project = 'garden'").run();

		expect(store.sharingReviewSummary()).toEqual([
			expect.objectContaining({ private_count: 1, shareable_count: 0, total_count: 1 }),
		]);
	});
});
