/* Who receives a memory after a request to save or remove a folder's Space, against docs/adr/0011.
 * Approvals are written here for each memory and never read from a store, a filter or a label. Up to
 * 0.52.0-rc.5 each of these requests was carried out, and changed the recipients. Today none does:
 * the approved peers keep receiving, nobody else starts to, and a withdrawal still takes effect. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { seedEarlierProjectMapping } from "./earlier-project-mapping-test-fixtures.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import {
	type DeviceId,
	openDevice,
	PEERS,
	type ProjectName,
	type Report,
	runSteps,
	type Step,
} from "./project-move-recipients-test-fixtures.js";
import {
	deleteProjectScopeSettingsMapping,
	type UpsertProjectScopeMappingInput,
	upsertProjectScopeSettingsMapping,
	upsertProjectScopeSettingsMappings,
} from "./project-scope-settings.js";
import { ensureScopeBackfillScopes } from "./scope-backfill.js";
import type { MemoryStore } from "./store.js";
import { setPeerProjectFilter } from "./sync-discovery.js";

type Device = Awaited<ReturnType<typeof openDevice>>;
/** The peers approved for a memory of each Project. Their filters are in the fixtures. */
const APPROVED: Record<ProjectName, string> = { Alpha: "ACD", Beta: "BCE" };
const REMOTE = { Alpha: "https://example.test/site/Alpha.git", Beta: "https://example.test/x.git" };
const FOLDER = "/work/site";
const REPORT: Step = { do: "report" };
let root: string;
const opened: Device[] = [];

beforeEach(() => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	root = mkdtempSync(join(tmpdir(), "codemem-mapping-recipients-"));
});
afterEach(() => {
	for (const { store } of opened.splice(0)) store.close();
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

async function open(id: DeviceId, link: Device["link"], name: string = id): Promise<Device> {
	const dir = join(root, name);
	mkdirSync(dir);
	vi.stubEnv("CODEMEM_CONFIG", join(dir, "config.json"));
	const device = await openDevice({ id, link, dir });
	opened.push(device);
	return device;
}

async function reportOf(device: Device): Promise<Report> {
	const [report] = await runSteps(device, [REPORT]);
	if (!report) throw new Error("No report");
	return report;
}

/** The peers offered the copy the device holds now, such as "ACD". Both routes must agree. */
function recipients({ offers }: Report, title: string): string {
	const [ops, snapshot] = (["ops", "snapshot"] as const).map((route) =>
		PEERS.filter((peer) =>
			offers[peer]?.[route].some((item) => JSON.parse(item.payload_json ?? "{}").title === title),
		).join(""),
	);
	expect(snapshot, `${title} by snapshot and by ops`).toBe(ops);
	return ops ?? "";
}
async function expectRecipients(device: Device, approved: Record<string, string>): Promise<void> {
	const report = await reportOf(device);
	const actual = Object.keys(approved).map((title) => [title, recipients(report, title)]);
	expect(Object.fromEntries(actual)).toEqual(approved);
}

/** A session in the folder. Without a remote it has no repository evidence, as before 0.52. */
function session(store: MemoryStore, project: ProjectName, remote?: string): number {
	const id = store.startSession({ project, cwd: FOLDER, user: "synthetic" });
	const metadata = remote ? { [REPOSITORY_IDENTITY_METADATA_KEY]: remote } : {};
	store.db
		.prepare("UPDATE sessions SET git_remote = NULL, metadata_json = ? WHERE id = ?")
		.run(JSON.stringify(metadata), id);
	return id;
}
const capture = (store: MemoryStore, sessionId: number, title: string): number =>
	store.remember(sessionId, "discovery", title, `${title} body`, 0.8, [], { visibility: "shared" });

const mapFolder = (store: MemoryStore, scopeId: string, folder = FOLDER) =>
	seedEarlierProjectMapping(store.db, {
		workspaceIdentity: folder,
		projectPattern: folder,
		scopeId,
	});

type Ask = (store: MemoryStore, id: number, deviceId?: string) => unknown;
const save =
	(change: (id: number) => UpsertProjectScopeMappingInput): Ask =>
	({ db }, id, deviceId) =>
		upsertProjectScopeSettingsMapping(db, { ...change(id), deviceId });
const newFolder = { workspace_identity: "/work/new", project_pattern: "Alpha" };
const LOCAL = "local-default";
const ASKS: Record<string, Ask> = {
	"another priority": save((id) => ({ id, scope_id: LOCAL, priority: 7 })),
	"a Team's Space": save((id) => ({ id, scope_id: "team" })),
	"a Team's Space for the Project's folder": save(() => ({
		workspace_identity: FOLDER,
		scope_id: "team",
	})),
	"a Team's Space for a pattern": save(() => ({
		project_pattern: "/work/si*",
		scope_id: "team",
	})),
	"a new folder kept on this device": save(() => ({ ...newFolder, scope_id: LOCAL })),
	"a batch with one change": ({ db }, id, deviceId) =>
		upsertProjectScopeSettingsMappings(
			db,
			[
				{ id, scope_id: LOCAL },
				{ ...newFolder, scope_id: LOCAL },
			],
			{ deviceId },
		),
	"its removal": ({ db }, id, deviceId) => deleteProjectScopeSettingsMapping(db, id, { deviceId }),
};

const REFUSALS = [
	"project_mapping_change_unavailable",
	"legacy_shared_review_reassignment_unavailable",
];

/** Asks with and without a device. The checks after it decide whether a request that isn't refused
 * was answered without a change, as today, or carried out, as in an earlier version. */
function ask(store: MemoryStore, request: Ask, id: number): void {
	for (const deviceId of [undefined, store.deviceId]) {
		try {
			request(store, id, deviceId);
		} catch (error) {
			if (!REFUSALS.includes((error as { code?: string }).code ?? "")) throw error;
		}
	}
}

/** Everything a carried out request wrote: scopes, revisions, ops, evidence, mappings and grants. */
function stored({ db }: MemoryStore) {
	const all = (sql: string) => db.prepare(sql).all();
	return {
		memories: all("SELECT id, scope_id, rev, project, metadata_json FROM memory_items ORDER BY id"),
		sessions: all("SELECT id, project, git_remote, metadata_json FROM sessions ORDER BY id"),
		ops: all(
			"SELECT op_id, entity_id, op_type, scope_id, clock_rev FROM replication_ops ORDER BY 1",
		),
		mappings: all("SELECT * FROM project_scope_mappings ORDER BY id"),
		grants: all("SELECT * FROM scope_memberships ORDER BY scope_id, device_id"),
	};
}

describe("a memory whose session has no proof of its repository", () => {
	/** Other sessions in its folder. Up to 0.52.0-rc.5 a request copied their remote to this one. */
	const neighbors: Record<string, string[]> = {
		"no other session": [],
		"a session with the approved remote": [REMOTE.Alpha],
		"sessions with two remotes": [REMOTE.Alpha, REMOTE.Beta],
	};
	const unrelated = "/work/elsewhere";
	const again: Ask = ({ db }, id, deviceId) =>
		upsertProjectScopeSettingsMapping(db, { id, scope_id: LOCAL, deviceId });

	it.each(
		Object.keys(neighbors).flatMap((beside) =>
			["the same Space", "another priority", "a batch with one change", "its removal"].map(
				(request) => ({ beside, request }),
			),
		),
	)(
		"stays unsent beside $beside when an unrelated folder asks for $request",
		async ({ beside, request }) => {
			// Arrange: an older memory filed in Team by its name alone, and a proven one approved for A, C, D.
			const author = await open("author", "space");
			const { store } = author;
			const unproven = session(store, "Alpha");
			const quartz = capture(store, unproven, "quartz");
			store.db
				.prepare("UPDATE memory_items SET scope_id = 'team', metadata_json = '{}' WHERE id = ?")
				.run(quartz);
			for (const remote of neighbors[beside] ?? []) session(store, "Alpha", remote);
			await runSteps(author, [{ do: "capture", title: "harbor", project: "Alpha" }]);
			const id = mapFolder(store, LOCAL, unrelated);
			const before = stored(store);

			// Act
			ask(store, ASKS[request] ?? again, id);
			capture(store, unproven, "willow");
			await runSteps(author, [{ do: "backfill", by: "full" }]);

			// Assert: nobody was approved for the unproven memory or for a later one beside it.
			const approved = { quartz: "", willow: "", harbor: APPROVED.Alpha };
			await expectRecipients(author, approved);
			expect(stored(store).sessions).toEqual(before.sessions);
			expect(stored(store).mappings).toEqual(before.mappings);
		},
	);
});

describe("a folder that holds more than this device's own captures of one Project", () => {
	/** A file import that names this device, a disputed memory, its sibling and a capture. */
	async function mixedFolder(link: Device["link"]) {
		const file = join(root, "export.json");
		const earlier = await open("author", "paired", "earlier");
		capture(earlier.store, session(earlier.store, "Alpha", REMOTE.Alpha), "imported");
		await runSteps(earlier, [{ do: "export", file }]);
		const author = await open("author", link);
		const { store } = author;
		await runSteps(author, [{ do: "import", file }]);
		const disputed = session(store, "Alpha", REMOTE.Alpha);
		capture(store, disputed, "relabeled");
		store.db.prepare("UPDATE memory_items SET project = 'Beta' WHERE title = 'relabeled'").run();
		capture(store, disputed, "sibling");
		capture(store, session(store, "Alpha", REMOTE.Alpha), "own");
		store.db.prepare("UPDATE memory_items SET scope_id = ?").run(LOCAL);
		store.db.prepare("UPDATE sessions SET cwd = ?").run(FOLDER);
		return author;
	}

	it.each(Object.keys(ASKS))("keeps every copy as it was when asked for %s", async (request) => {
		// Arrange: everything in the folder is kept on this device, over a broader Team mapping.
		const author = await mixedFolder("space");
		const { store } = author;
		await runSteps(author, [{ do: "capture", title: "harbor", project: "Alpha" }]);
		mapFolder(store, "team", "/work/*");
		const id = mapFolder(store, LOCAL);
		const [before, held] = [stored(store), (await reportOf(author)).held];
		expect(held).toMatchObject({ imported: { writtenHere: false }, own: { writtenHere: true } });

		// Act
		ask(store, ASKS[request] as Ask, id);

		// Assert
		const local = { imported: "", relabeled: "", sibling: "", own: "" };
		await expectRecipients(author, { ...local, harbor: APPROVED.Alpha });
		expect((await reportOf(author)).held).toEqual(held);
		expect(stored(store)).toEqual(before);
	});
});

describe.each(["space", "paired"] as const)("sharing by %s after every request", (link) => {
	it("keeps the approved peers through edits, captures, arrivals and a withdrawal", async () => {
		// Arrange: Alpha goes to A, C and D, and Beta to B, C and E. A withheld memory goes to nobody.
		const author = await open("author", link);
		const { store } = author;
		await runSteps(author, [
			{ do: "capture", title: "quartz", project: "Alpha" },
			{ do: "capture", title: "harbor", project: "Beta" },
			{ do: "capture", title: "withheld", project: "Alpha" },
		]);
		store.db.exec(`UPDATE memory_items SET scope_id = 'legacy-shared-review'
			WHERE title = 'withheld'`);
		store.db.exec(`DELETE FROM replication_ops WHERE payload_json LIKE '%"withheld"%'`);
		const id = mapFolder(store, LOCAL);
		// Without a coordinator, a folder can only be kept in the device's own Space.
		const asks = Object.keys(ASKS).filter((name) => link === "space" || !name.includes("Team"));
		const withheld = store.db
			.prepare("SELECT id FROM memory_items WHERE title = 'withheld'")
			.pluck()
			.get() as number;
		// Where the peers would receive it: their Space, or this device's own for paired devices.
		ensureScopeBackfillScopes(store.db);
		const assign: Ask = () =>
			store.reassignMemoryScope(withheld, link === "space" ? "team" : LOCAL);
		const askForAll = () => {
			for (const name of asks) ask(store, ASKS[name] as Ask, id);
			ask(store, assign, id);
		};
		// The shared sessions are in the mapped folder, so a save for it reaches their memories.
		store.db.prepare("UPDATE sessions SET cwd = ?").run(FOLDER);
		const { Alpha, Beta } = APPROVED;
		await expectRecipients(author, { quartz: Alpha, harbor: Beta, withheld: "" });

		// Act
		askForAll();

		// Assert: the same peers, for what they had, an edit, and later captures.
		await expectRecipients(author, { quartz: Alpha, harbor: Beta, withheld: "" });
		await runSteps(author, [
			{ do: "edit", title: "quartz", body: "edited after the requests" },
			{ do: "capture", title: "willow", beside: "quartz" },
			{ do: "capture", title: "ember", project: "Beta" },
		]);
		const approved = { quartz: Alpha, willow: Alpha, harbor: Beta, ember: Beta, withheld: "" };
		await expectRecipients(author, approved);

		// The offers are real: A stores exactly the approved copies, by source key and revision.
		const sent = await reportOf(author);
		const relay = await open("A", link);
		const items = sent.offers.A?.snapshot ?? [];
		await runSteps(relay, [{ do: "merge", from: "author", items }]);
		const copy = (title: string) => {
			const { key, rev, body } = sent.held[title] ?? {};
			return { key, rev, body };
		};
		const { held } = await reportOf(relay);
		expect(Object.keys(held).sort()).toEqual(["quartz", "willow"]);
		expect(held).toMatchObject({ quartz: copy("quartz"), willow: copy("willow") });
		expect(held.quartz).toMatchObject({ rev: 2, body: "edited after the requests" });

		// A withdrawal still takes effect, and leaves the other peers as they were.
		vi.stubEnv("CODEMEM_CONFIG", join(author.dir, "config.json"));
		await withdraw(author, "D");
		askForAll();
		await expectRecipients(author, { ...approved, quartz: "AC", willow: "AC" });
	});
});

/** Removes the peer from the Space's roster, or excludes Alpha from what a paired one gets. */
async function withdraw(author: Device, peer: "D"): Promise<void> {
	if (author.link === "space")
		return void (await runSteps(author, [{ do: "roster", epoch: 2, without: [peer] }]));
	setPeerProjectFilter(author.store.db, peer, { include: [], exclude: ["Alpha", "Beta"] });
}
