/* ADR 0009 Decision 2: the preview an admin sees before a Project's record changes. */
import Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PROJECT_SPACE_RECORDS_FEATURE } from "./coordinator-project-space-store.js";
import type {
	CoordinatorEnrollment,
	CoordinatorScope,
	CoordinatorScopeMembership,
} from "./coordinator-store-contract.js";
import { toJson } from "./db.js";
import { localReadContext } from "./local-read-context.js";
import {
	change,
	idFrom,
	MIA,
	openCheckedStore,
	receive,
	SELF,
	SELF_KEY,
	TOM,
	text,
} from "./memory-author-check-test-fixtures.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import {
	FILING_EVIDENCE_MISSING,
	type ProjectRecordEvidence,
	previewProjectRecordChange,
} from "./project-record-preview.js";
import { PROJECT_NAME_SOURCE_METADATA_KEY } from "./project-space-filing.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { getSyncResetState, loadMemorySnapshotPageForPeer } from "./sync-replication.js";
import { initTestSchema } from "./test-utils.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

const NOW = "2026-12-19T12:00:00.000Z";
const LATER = "2026-12-19T12:05:00.000Z";
const EARLIER = "2026-12-19T11:00:00.000Z";
const ADMIN = "admin";

let db: InstanceType<typeof Database>;

const check = vi.hoisted(() => ({ on: true }));
vi.mock("./memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

beforeEach(() => {
	check.on = true;
	db = new Database(":memory:");
	initTestSchema(db);
});

const scope = (scopeId: string): CoordinatorScope => ({
	scope_id: scopeId,
	label: scopeId,
	kind: "team",
	authority_type: "coordinator",
	coordinator_id: null,
	group_id: "team",
	manifest_issuer_device_id: null,
	membership_epoch: 1,
	manifest_hash: null,
	status: "active",
	created_at: NOW,
	updated_at: NOW,
});

const member = (scopeId: string, deviceId: string): CoordinatorScopeMembership => ({
	scope_id: scopeId,
	device_id: deviceId,
	role: "member",
	status: "active",
	membership_epoch: 1,
	coordinator_id: null,
	group_id: "team",
	manifest_issuer_device_id: null,
	manifest_hash: null,
	signed_manifest_json: null,
	updated_at: NOW,
});

function device(
	deviceId: string,
	opts: { identity?: string; online?: boolean; enabled?: boolean; older?: boolean } = {},
): CoordinatorEnrollment {
	return {
		group_id: "team",
		device_id: deviceId,
		public_key: deviceId,
		fingerprint: deviceId,
		identity_id: opts.identity ?? null,
		display_name: deviceId,
		enabled: opts.enabled === false ? 0 : 1,
		created_at: NOW,
		presence_expires_at: opts.online === false ? EARLIER : LATER,
		presence_capabilities: { sync_features: opts.older ? [] : [PROJECT_SPACE_RECORDS_FEATURE] },
	};
}

/**
 * Stores memories of `garden`. A memory from another device arrived by sync. Without `source` a
 * memory was written before names were recorded, and `identity` is its session's repository.
 */
function memories(
	count: number,
	opts: {
		scope: string;
		author?: string;
		remote?: string;
		chosen?: boolean;
		identity?: string;
		source?: string;
	},
): void {
	const received = opts.author !== undefined;
	const sessionId = Number(
		db
			.prepare(`INSERT INTO sessions(started_at, cwd, project, git_remote, user, tool_version,
				metadata_json) VALUES (?, '/work/garden', 'garden', ?, ?, ?, ?)`)
			.run(
				NOW,
				opts.remote ?? null,
				received ? "sync" : "user",
				received ? "sync_replication" : "test",
				sessionMetadata(opts),
			).lastInsertRowid,
	);
	for (let i = 0; i < count; i++) {
		db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at,
			updated_at, rev, active, visibility, scope_id, origin_device_id, project, metadata_json)
			VALUES (?, 'discovery', 'title', 'body', ?, ?, 1, 1, 'shared', ?, ?, 'garden', ?)`).run(
			sessionId,
			NOW,
			NOW,
			opts.scope,
			opts.author ?? ADMIN,
			toJson(opts.source ? { [PROJECT_NAME_SOURCE_METADATA_KEY]: opts.source } : {}),
		);
	}
}

function sessionMetadata(opts: { chosen?: boolean; identity?: string }): string | null {
	if (opts.chosen) return toJson({ [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" });
	return opts.identity ? toJson({ [REPOSITORY_IDENTITY_METADATA_KEY]: opts.identity }) : null;
}

function team(teamId: string, identities: string[]): void {
	const common = "'local', '1', 'applied', ?, ?";
	db.prepare(`INSERT INTO policy_teams(team_id, display_name, status, provenance, revision,
		migration_state, idempotency_key, created_at, updated_at)
		VALUES (?, ?, 'active', ${common}, ?)`).run(teamId, teamId, `team:${teamId}`, NOW, NOW);
	for (const identity of identities)
		db.prepare(`INSERT INTO policy_team_memberships(team_id, identity_id, role, status, provenance,
			revision, migration_state, idempotency_key, created_at, updated_at)
			VALUES (?, ?, 'member', 'active', ${common}, ?)`).run(
			teamId,
			identity,
			`m:${teamId}:${identity}`,
			NOW,
			NOW,
		);
}

/**
 * garden is in Space A. A holds this admin device, alice's laptop, carol's offline tablet and
 * dave's disabled phone. B holds the admin, bob's studio and erin's older client.
 */
function evidence(overrides: Partial<ProjectRecordEvidence> = {}): ProjectRecordEvidence {
	return {
		localDeviceId: ADMIN,
		records: [
			{
				group_id: "team",
				project_name: "garden",
				scope_id: "space-a",
				approved_remotes: [],
				revision: 3,
				updated_at: NOW,
			},
		],
		lastChange: 3,
		scopes: [scope("space-a"), scope("space-b")],
		memberships: [
			...[ADMIN, "laptop", "tablet", "phone"].map((id) => member("space-a", id)),
			...[ADMIN, "studio", "legacy"].map((id) => member("space-b", id)),
		],
		devices: [
			device(ADMIN, { identity: "adam" }),
			device("laptop", { identity: "alice" }),
			device("tablet", { identity: "carol", online: false }),
			device("phone", { identity: "dave", enabled: false }),
			device("studio", { identity: "bob" }),
			device("legacy", { identity: "erin", older: true }),
		],
		now: NOW,
		...overrides,
	};
}

function storeGarden(): void {
	memories(2, { scope: "space-a", chosen: true });
	memories(1, { scope: "space-a", remote: "https://example.test/fork/garden.git" });
	memories(2, { scope: "space-a", author: "laptop" });
	memories(1, { scope: "space-a", author: "tablet" });
	memories(1, { scope: "space-a", author: "phone" });
}

const move = { projectName: "garden", scopeId: "space-b", approvedRemotes: [] };

describe("previewing with memories this device can't read", () => {
	it("names every recipient, but no count or author of memories this device may not read", () => {
		storeGarden();
		// This device wrote it in Local only, so it stays readable and counted.
		memories(1, { scope: "local-default", chosen: true });
		db.prepare(`INSERT INTO sync_device(device_id, public_key, fingerprint, created_at)
			VALUES (?, 'k', 'fp', 'now')`).run(ADMIN);

		const stored = previewProjectRecordChange(db, move, evidence());
		const shown = previewProjectRecordChange(db, move, evidence(), localReadContext(db));

		const { devices, authors, offline_authors, retired_authors, ...decided } = shown;
		expect(stored).toMatchObject(decided);
		const access = ({ devices }: typeof shown) => devices.map((d) => [d.device_id, d.access]);
		expect(access(shown)).toEqual(access(stored));
		expect(stored.devices.every((d) => d.memories !== null)).toBe(true);
		expect(devices.every((d) => d.memories === null)).toBe(true);
		expect(authors).toMatchObject([{ device_id: ADMIN, memories: 1 }]);
		expect([offline_authors.devices, retired_authors.devices]).toEqual([0, 0]);
	});
});

describe("previewing a Project record change", () => {
	it("counts who gains and loses the Project's memories, by device, person and Team", () => {
		storeGarden();
		team("docs", ["alice", "bob"]);

		const preview = previewProjectRecordChange(db, move, evidence());

		expect(preview.current).toEqual({ scope_id: "space-a", approved_remotes: [], revision: 3 });
		expect(preview.unchanged).toBe(false);
		// Only the admin's 2 chosen memories reach B. The other authors are not in B, so theirs go
		// to Local only, and the admin's memory from an unapproved remote stays in A. Each device
		// keeps what it wrote, so a loss leaves out its own memories.
		expect(preview.devices.map((d) => [d.device_id, d.access, d.memories])).toEqual([
			[ADMIN, "loses", 4],
			["laptop", "loses", 5],
			["legacy", "gains", 2],
			["phone", "loses", 6],
			["studio", "gains", 2],
			["tablet", "loses", 6],
		]);
		expect(preview.people).toEqual([
			{ identity_id: "adam", access: "loses", devices: [ADMIN] },
			{ identity_id: "alice", access: "loses", devices: ["laptop"] },
			{ identity_id: "bob", access: "gains", devices: ["studio"] },
			{ identity_id: "carol", access: "loses", devices: ["tablet"] },
			{ identity_id: "dave", access: "loses", devices: ["phone"] },
			{ identity_id: "erin", access: "gains", devices: ["legacy"] },
		]);
		expect(preview.teams).toEqual([
			{ team_id: "docs", name: "docs", gains: ["bob"], loses: ["alice"] },
		]);
		expect(preview.uncounted_devices.map((d) => d.device_id)).toEqual(["legacy", "studio"]);
		expect(preview.unknown).toEqual([]);
		expect(preview.needs_review).toBe(false);
	});

	it("counts offline and retired authors apart from those who refile now", () => {
		storeGarden();

		const preview = previewProjectRecordChange(db, move, evidence());

		// Authors outside B refile to Local only, which is a move too.
		expect(preview.authors.map((a) => [a.device_id, a.status, a.memories])).toEqual([
			[ADMIN, "online", 2],
			["laptop", "online", 2],
			["phone", "retired", 1],
			["tablet", "offline", 1],
		]);
		expect(preview.offline_authors).toEqual({ devices: 1, memories: 1 });
		expect(preview.retired_authors).toEqual({ devices: 1, memories: 1 });
	});

	it("names the older clients in either Space", () => {
		const preview = previewProjectRecordChange(
			db,
			move,
			evidence({
				devices: [...evidence().devices.filter((d) => d.device_id !== "tablet"), device("tablet")],
			}),
		);

		expect(preview.older_clients).toEqual([
			{ device_id: "legacy", name: "legacy", scope_id: "space-b" },
		]);
	});

	it("says it cannot count memories of a Space this device is not in", () => {
		storeGarden();
		const memberships = evidence().memberships.filter(
			(m) => !(m.scope_id === "space-a" && m.device_id === ADMIN),
		);

		const preview = previewProjectRecordChange(db, move, evidence({ memberships }));

		expect(preview.devices.every((d) => d.memories === null)).toBe(true);
		expect(preview.authors.find((a) => a.device_id === "laptop")?.memories).toBeNull();
		expect(preview.unknown).toEqual(["old_space_not_counted"]);
		expect(preview.needs_review).toBe(true);
	});

	it("flags a member the device listing does not include", () => {
		const devices = evidence().devices.filter((d) => d.device_id !== "studio");

		const preview = previewProjectRecordChange(db, move, evidence({ devices }));

		expect(preview.unknown).toEqual(["device_not_listed:studio"]);
		expect(preview.needs_review).toBe(true);
	});

	it("previews deleting a record as every member losing access and authors keeping their own", () => {
		storeGarden();

		const preview = previewProjectRecordChange(
			db,
			{ projectName: "garden", scopeId: null, approvedRemotes: [] },
			evidence(),
		);

		expect(preview.devices.map((d) => [d.device_id, d.access, d.memories])).toEqual([
			[ADMIN, "loses", 4],
			["laptop", "loses", 5],
			["phone", "loses", 6],
			["tablet", "loses", 6],
		]);
		// All 3 of this device's memories come back to it, the unapproved one too.
		expect(preview.authors.find((a) => a.device_id === ADMIN)?.memories).toBe(3);
		expect(preview.uncounted_devices).toEqual([]);
	});

	it("reports a proposal identical to the record as unchanged", () => {
		const preview = previewProjectRecordChange(
			db,
			{ projectName: "garden", scopeId: "space-a", approvedRemotes: [] },
			evidence(),
		);

		expect(preview.unchanged).toBe(true);
		expect(preview.devices).toEqual([]);
	});

	it("previews the same record as moving this device's passing memories from another Space", () => {
		memories(1, { scope: "space-b", chosen: true });
		const same = { projectName: "garden", scopeId: "space-a", approvedRemotes: [] };

		const preview = previewProjectRecordChange(db, same, evidence());

		expect(preview.unchanged).toBe(false);
		// The rewrite notifies B, so its members drop their copies there.
		expect(preview.source_scope_ids).toEqual(["space-b"]);
		expect(preview.authors).toEqual([expect.objectContaining({ device_id: ADMIN, memories: 1 })]);
		expect(
			preview.devices.filter((d) => d.access === "loses").map((d) => [d.device_id, d.memories]),
		).toEqual(expect.arrayContaining([["studio", 1]]));
	});

	it("previews the same record as moving this device's passing memories out of Local only", () => {
		memories(2, { scope: "local-default", chosen: true });
		// Fails the check, so it stays in Local only.
		memories(1, { scope: "local-default" });
		const same = { projectName: "garden", scopeId: "space-a", approvedRemotes: [] };

		const preview = previewProjectRecordChange(db, same, evidence());

		expect(preview.unchanged).toBe(false);
		expect(preview.authors).toEqual([expect.objectContaining({ device_id: ADMIN, memories: 2 })]);
		expect(gains(preview)).toEqual([
			["laptop", 2],
			["tablet", 2],
		]);
	});
});

/** Adds Space B memberships for these devices. */
const alsoInB = (...ids: string[]) => ({
	memberships: [...evidence().memberships, ...ids.map((id) => member("space-b", id))],
});

const gains = (preview: ReturnType<typeof previewProjectRecordChange>) =>
	preview.devices
		.filter((d) => d.access === "gains")
		.map((d) => [d.device_id, d.memories] as const);

describe("predicting what each device's refile and removal will do", () => {
	it("moves an author's memories into the new Space only when the author is a member there", () => {
		memories(2, { scope: "space-a", author: "laptop", chosen: true });
		memories(1, { scope: "space-a", author: "tablet", chosen: true });

		const preview = previewProjectRecordChange(db, move, evidence(alsoInB("laptop")));

		// tablet is not in B, so its memory goes to Local only and studio never receives it.
		expect(gains(preview)).toEqual([
			["legacy", 2],
			["studio", 2],
		]);
		expect(preview.devices.find((d) => d.device_id === "tablet")).toMatchObject({
			access: "loses",
			memories: 2,
		});
	});

	it("keeps a retired author's memories out of the new Space and in the retired tally", () => {
		memories(1, { scope: "space-a", author: "phone", chosen: true });

		const preview = previewProjectRecordChange(db, move, evidence(alsoInB("phone")));

		expect(gains(preview)).toEqual([]);
		expect(preview.retired_authors).toEqual({ devices: 1, memories: 1 });
	});

	it("counts a received memory without filing evidence as unknown", () => {
		memories(1, { scope: "space-a", author: "laptop" });

		const preview = previewProjectRecordChange(db, move, evidence(alsoInB("laptop")));

		expect(gains(preview)).toEqual([
			["legacy", null],
			["studio", null],
		]);
		expect(preview.authors.find((a) => a.device_id === "laptop")?.memories).toBeNull();
		expect(preview.unknown).toEqual([FILING_EVIDENCE_MISSING]);
		expect(preview.needs_review).toBe(true);
	});

	it("counts the memories an approved remote brings into the same Space for its members", () => {
		const remote = "example.test/team/garden";
		memories(1, { scope: "local-default", identity: `https://${remote}.git` });

		const preview = previewProjectRecordChange(
			db,
			{ projectName: "garden", scopeId: "space-a", approvedRemotes: [remote] },
			evidence(),
		);

		// dave's disabled phone is a member but no recipient, so it gains nothing.
		expect(gains(preview)).toEqual([
			["laptop", 1],
			["tablet", 1],
		]);
		expect(preview.authors).toEqual([
			{ device_id: ADMIN, name: ADMIN, memories: 1, status: "online" },
		]);
	});

	it("leaves out a member whose only memories there are its own", () => {
		memories(2, { scope: "space-a", author: "laptop" });

		const preview = previewProjectRecordChange(db, move, evidence());

		expect(preview.devices.map((d) => d.device_id)).not.toContain("laptop");
		expect(preview.people.map((p) => p.identity_id)).not.toContain("alice");
	});

	it("names every new member as not counted, even one whose memories this device holds", () => {
		memories(1, { scope: "space-a", author: "studio", chosen: true });
		const memberships = [...evidence().memberships, member("space-a", "studio")];

		const preview = previewProjectRecordChange(db, move, evidence({ memberships }));

		expect(preview.uncounted_devices.map((d) => d.device_id)).toEqual(["legacy", "studio"]);
	});

	it("previews an older memory by its session's repository identity, as the refile files it", () => {
		const approved = "example.test/team/garden";
		memories(1, { scope: "local-default", identity: `git@example.test:team/garden.git` });
		memories(1, { scope: "local-default", remote: `https://${approved}.git` });
		memories(1, { scope: "local-default", identity: "/home/dev/garden" });

		const preview = previewProjectRecordChange(
			db,
			{ projectName: "garden", scopeId: "space-a", approvedRemotes: [approved] },
			evidence(),
		);

		expect(preview.authors).toEqual([
			{ device_id: ADMIN, name: ADMIN, memories: 1, status: "online" },
		]);
	});

	// A folder name stays with its author, as the refile leaves it.
	it("applies the proposed record's filing check to the name source a received copy recorded", () => {
		memories(1, { scope: "space-a", author: "laptop", source: "chosen" });
		memories(1, { scope: "space-a", author: "laptop", source: "folder" });

		const preview = previewProjectRecordChange(db, move, evidence(alsoInB("laptop")));

		expect(gains(preview)).toEqual([
			["legacy", 1],
			["studio", 1],
		]);
		expect(preview.unknown).toEqual([]);
	});
});

const makePrivate = () => db.prepare("UPDATE memory_items SET visibility = 'private'").run();

describe("private memories in the preview", () => {
	it("counts no other device gaining or losing a private memory, which sync never sends it", () => {
		memories(1, { scope: "space-a", author: "laptop", chosen: true });
		makePrivate();

		const preview = previewProjectRecordChange(db, move, evidence(alsoInB("laptop")));

		expect(preview.devices).toEqual([]);
		expect(preview.people).toEqual([]);
	});

	it("still counts a private memory in its author's movement", () => {
		memories(1, { scope: "space-a", chosen: true });
		makePrivate();

		const preview = previewProjectRecordChange(db, move, evidence());

		expect(preview.authors).toEqual([
			{ device_id: ADMIN, name: ADMIN, memories: 1, status: "online" },
		]);
		expect(preview.devices).toEqual([]);
	});

	it("counts a shared memory beside a private one", () => {
		memories(1, { scope: "space-a", author: "laptop", chosen: true });
		makePrivate();
		memories(1, { scope: "space-a", author: "laptop", chosen: true });

		const preview = previewProjectRecordChange(db, move, evidence(alsoInB("laptop")));

		expect(gains(preview)).toEqual([
			["legacy", 1],
			["studio", 1],
		]);
	});
});

/** No record yet: garden's memories already sit in Space A. */
const firstRecord = (overrides: Partial<ProjectRecordEvidence> = {}) =>
	evidence({ records: [], ...alsoInB("laptop"), ...overrides });

describe("a first record whose memories already sit in another Space", () => {
	it("counts the members of that Space as having seen them, and losing them when they move", () => {
		memories(2, { scope: "space-a", author: "laptop", chosen: true });

		const preview = previewProjectRecordChange(db, move, firstRecord());

		// The admin is in both Spaces and already holds them, so it gains nothing.
		expect(preview.devices.map((d) => [d.device_id, d.access, d.memories])).toEqual([
			["legacy", "gains", 2],
			["phone", "loses", 2],
			["studio", "gains", 2],
			["tablet", "loses", 2],
		]);
		expect(preview.unknown).toEqual([]);
	});

	it("marks the counts unknown when that Space's memberships could not be read", () => {
		memories(2, { scope: "space-a", author: "laptop", chosen: true });
		const memberships = firstRecord().memberships.filter((m) => m.scope_id !== "space-a");

		const preview = previewProjectRecordChange(
			db,
			move,
			firstRecord({ memberships, unreadableScopeIds: ["space-a"] }),
		);

		expect(preview.devices.find((d) => d.device_id === "studio")).toMatchObject({
			access: "gains",
			memories: null,
		});
		expect(preview.devices.every((d) => d.memories === null)).toBe(true);
		expect(preview.unknown).toEqual(["memberships_unreadable:space-a"]);
		expect(preview.needs_review).toBe(true);
	});

	it("says it cannot count that Space's memories when this device is not in it", () => {
		memories(1, { scope: "space-a", author: "laptop", chosen: true });
		const memberships = firstRecord().memberships.filter(
			(m) => !(m.scope_id === "space-a" && m.device_id === ADMIN),
		);

		const preview = previewProjectRecordChange(db, move, firstRecord({ memberships }));

		expect(preview.unknown).toEqual(["space_not_counted:space-a"]);
		expect(preview.devices.find((d) => d.device_id === "tablet")).toMatchObject({
			access: "loses",
			memories: null,
		});
	});
});

describe("known changes when this device is not in the old Space", () => {
	/** The admin left A. Alice's laptop is in both Spaces. */
	const outsideOld = () =>
		evidence({
			memberships: [
				...evidence().memberships.filter(
					(m) => !(m.scope_id === "space-a" && m.device_id === ADMIN),
				),
				member("space-b", "laptop"),
			],
		});

	it("keeps a member of both Spaces that gains this device's Local only memories", () => {
		memories(1, { scope: "local-default", chosen: true });

		const preview = previewProjectRecordChange(db, move, outsideOld());

		// Old Space memories can't reach the laptop anew, since it is in A, so its count is known.
		expect(preview.devices.find((d) => d.device_id === "laptop")).toEqual({
			device_id: "laptop",
			name: "laptop",
			identity_id: "alice",
			access: "gains",
			memories: 1,
		});
		expect(preview.people).toContainEqual({
			identity_id: "alice",
			access: "gains",
			devices: ["laptop"],
		});
		// A new member outside A may also gain A's memories, which this device can't count.
		expect(preview.devices.find((d) => d.device_id === "studio")).toMatchObject({
			access: "gains",
			memories: null,
		});
		expect(preview.unknown).toEqual(["old_space_not_counted"]);
	});
});

describe("devices the coordinator does not send to", () => {
	/** frank's kiosk is a disabled member of B, and gina's revoked desk a member of B. */
	const withInactive = () =>
		evidence({
			memberships: [
				...evidence().memberships,
				member("space-b", "kiosk"),
				member("space-b", "desk"),
				member("space-b", "laptop"),
			],
			devices: [
				...evidence().devices,
				device("kiosk", { identity: "frank", enabled: false }),
				{ ...device("desk", { identity: "gina" }), revoked: true },
			],
		});

	it("leaves disabled and revoked members out of gains for devices, people and Teams", () => {
		memories(2, { scope: "space-a", chosen: true });
		team("ops", ["frank", "gina", "bob"]);

		const preview = previewProjectRecordChange(db, move, withInactive());

		expect(gains(preview)).toEqual([
			["legacy", 2],
			["studio", 2],
		]);
		expect(preview.people.filter((p) => p.access === "gains").map((p) => p.identity_id)).toEqual([
			"bob",
			"erin",
		]);
		expect(preview.teams).toEqual([{ team_id: "ops", name: "ops", gains: ["bob"], loses: [] }]);
	});

	it("keeps a disabled author's memories in the retired tally", () => {
		memories(1, { scope: "space-a", author: "kiosk", chosen: true });

		const preview = previewProjectRecordChange(db, move, withInactive());

		expect(preview.retired_authors).toEqual({ devices: 1, memories: 1 });
	});
});

describe("authors in the Spaces a first record's memories already sit in", () => {
	it("moves an author only in that Space to Local only, and its other members drop their copies", () => {
		// tablet is only in A. A is a source of the change, so tablet reads it and refiles.
		memories(2, { scope: "space-a", author: "tablet", chosen: true });

		const preview = previewProjectRecordChange(db, move, evidence({ records: [] }));

		expect(preview.source_scope_ids).toEqual(["space-a"]);
		expect(preview.authors.map((a) => [a.device_id, a.memories, a.status])).toEqual([
			["tablet", 2, "offline"],
		]);
		expect(preview.devices.map((d) => [d.device_id, d.access, d.memories])).toEqual([
			["admin", "loses", 2],
			["laptop", "loses", 2],
			["phone", "loses", 2],
		]);
	});

	it("leaves an author in none of the Spaces where it is, while the others drop their copies", () => {
		// ghost left A after writing, so it reads no change and keeps its memories in A.
		memories(1, { scope: "space-a", author: "ghost", chosen: true });
		const base = evidence({ records: [] });

		const preview = previewProjectRecordChange(db, move, {
			...base,
			devices: [...base.devices, device("ghost")],
		});

		expect(preview.authors).toEqual([]);
		expect(preview.devices.map((d) => [d.device_id, d.access])).toEqual([
			["admin", "loses"],
			["laptop", "loses"],
			["phone", "loses"],
			["tablet", "loses"],
		]);
	});

	it("names an older client in that Space, which holds the change", () => {
		memories(1, { scope: "space-a", author: "tablet", chosen: true });
		const base = evidence({ records: [] });
		const devices = base.devices.map((d) =>
			d.device_id === "laptop" ? device("laptop", { identity: "alice", older: true }) : d,
		);

		const preview = previewProjectRecordChange(db, move, { ...base, devices });

		expect(preview.older_clients.map((c) => [c.device_id, c.scope_id])).toEqual([
			["legacy", "space-b"],
			["laptop", "space-a"],
		]);
	});

	it("still moves an author in the old Space to Local only when the record leaves it", () => {
		memories(1, { scope: "space-a", author: "tablet", chosen: true });

		const preview = previewProjectRecordChange(db, move, evidence());

		expect(preview.source_scope_ids).toEqual([]);
		expect(preview.authors.map((a) => [a.device_id, a.memories])).toEqual([["tablet", 1]]);
	});
});

describe("an author whose source Space memberships could not be read", () => {
	it("may refile or stay, and the preview names only the unreadable Space", () => {
		memories(1, { scope: "space-a", author: "tablet", chosen: true });
		const memberships = evidence().memberships.filter((m) => m.scope_id !== "space-a");

		const preview = previewProjectRecordChange(
			db,
			move,
			evidence({ records: [], memberships, unreadableScopeIds: ["space-a"] }),
		);

		expect(preview.authors).toEqual([
			expect.objectContaining({ device_id: "tablet", memories: null }),
		]);
		expect(preview.unknown).toEqual(["memberships_unreadable:space-a"]);
	});
});

describe("memories that `memory import` brought in", () => {
	it("does not count them as this device's to refile", () => {
		memories(1, { scope: "space-a", chosen: true });
		const session = db
			.prepare(`INSERT INTO sessions(started_at, cwd, project, user, tool_version, metadata_json)
				VALUES (?, '/work/garden', 'garden', 'user', 'test', ?)`)
			.run(NOW, toJson({ [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" })).lastInsertRowid;
		db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at,
			updated_at, rev, active, visibility, scope_id, origin_device_id, project, metadata_json)
			VALUES (?, 'discovery', 'title', 'body', ?, ?, 1, 1, 'shared', 'space-a', 'local', 'garden',
				'{"source":"export"}')`).run(session, NOW, NOW);

		const preview = previewProjectRecordChange(db, move, evidence());

		expect(preview.authors.map((a) => [a.device_id, a.memories])).toEqual([[ADMIN, 1]]);
	});
});

describe("copies whose origin names no device", () => {
	const access = (preview: ReturnType<typeof previewProjectRecordChange>) =>
		preview.devices.map((d) => [d.device_id, d.access, d.memories] as const);

	it.each(["local", ""])(
		"counts a received copy with origin %j as lost where the Project leaves, never as an author's",
		(origin) => {
			// A peer sent it before it had a sync identity, so no author can be named.
			memories(1, { scope: "space-a", author: origin, chosen: true });

			const preview = previewProjectRecordChange(db, move, evidence());

			// Removal drops it from A. Its unknown author may refile it into B, or not.
			expect(access(preview)).toEqual(
				expect.arrayContaining([
					["laptop", "loses", 1],
					["tablet", "loses", 1],
					["studio", "gains", null],
				]),
			);
			expect(preview.authors).toEqual([]);
		},
	);

	it("counts it as lost by every member when the record is deleted", () => {
		memories(1, { scope: "space-a", author: "local", chosen: true });

		const preview = previewProjectRecordChange(
			db,
			{ projectName: "garden", scopeId: null, approvedRemotes: [] },
			evidence(),
		);

		expect(access(preview).filter(([, change]) => change === "loses")).toEqual(
			expect.arrayContaining([
				["laptop", "loses", 1],
				["tablet", "loses", 1],
			]),
		);
		expect(preview.authors).toEqual([]);
	});
});

describe("whether the evidence says who receives the Project", () => {
	it("does not call a member the listing leaves out an older client", () => {
		const devices = evidence().devices.filter((d) => d.device_id !== "studio");

		const preview = previewProjectRecordChange(db, move, evidence({ devices }));

		// legacy is listed, and its last presence lacks the record feature.
		expect(preview.older_clients.map((d) => d.device_id)).toEqual(["legacy"]);
	});

	const unlisted = () =>
		evidence({ devices: evidence().devices.filter((device) => device.device_id !== "studio") });

	it.each([
		["every member is listed", evidence, true],
		["only this device's own sync id is missing", () => evidence({ localDeviceId: null }), true],
		["a Space's members could not be read", unreadableSource, false],
		["the coordinator does not list a member", unlisted, false],
	])("when %s", (_label, read, verified) => {
		storeGarden();

		expect(previewProjectRecordChange(db, move, read()).recipients_verified).toBe(verified);
		// Deleting the record only withdraws access, so nothing holds it back.
		const stop = { ...move, scopeId: null };
		expect(previewProjectRecordChange(db, stop, read()).recipients_verified).toBe(true);
	});

	/** No record yet, and the memories sit in A, whose memberships failed to read. */
	function unreadableSource() {
		const memberships = evidence().memberships.filter((item) => item.scope_id !== "space-a");
		return evidence({ records: [], memberships, unreadableScopeIds: ["space-a"] });
	}
});

/** A private copy from Mia's device in the personal Space, whose person field isn't text. */
async function receivePrivateCopy(): Promise<void> {
	db = await openCheckedStore();
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
		group_id, membership_epoch, status, created_at, updated_at) VALUES ('personal:ada', 'Personal',
		'personal', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?)`).run(NOW, NOW);
	for (const deviceId of [SELF, MIA, TOM])
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES ('personal:ada', ?, 'member', 'active', 1, ?)`).run(deviceId, NOW);
	await refreshTestScopeRows(db, { [SELF]: SELF_KEY });
	const payload = text(MIA, {
		scope_id: "personal:ada",
		visibility: "private",
		workspace_id: "personal:ada",
		actor_id: 42,
		project: "garden",
	});
	const op = change(MIA, idFrom(MIA), { scope_id: "personal:ada", payload });
	expect(receive(db, MIA, [op], { unappliedStream: "personal:ada" }).applied).toBe(1);
}

/** What this device sends of the personal Space to another device that is in it. */
function sentToTom(): string[] {
	const boundary = getSyncResetState(db, "personal:ada");
	return loadMemorySnapshotPageForPeer(db, {
		scopeId: "personal:ada",
		peerDeviceId: TOM,
		localDeviceId: SELF,
		generation: boundary.generation,
		snapshotId: boundary.snapshot_id,
		baselineCursor: boundary.baseline_cursor,
	}).items.map((item) => item.entity_id);
}

describe("a private copy whose person field isn't text", () => {
	// Sync holds the copy by the claim, which names another person than the Space. With the check on
	// that claim is kept beside the memory, where the preview doesn't read: it counts one too many.
	it.each([
		{ state: "on", stored: null, kept: "42", lose: ["device-self", "phone"] },
		{ state: "off", stored: "42", kept: undefined, lose: [] },
	])("counts with the check $state", async ({ state, stored, kept, lose }) => {
		check.on = state === "on";
		await receivePrivateCopy();
		expect(db.prepare("SELECT actor_id FROM memory_items").pluck().get()).toBe(stored);
		expect(db.prepare("SELECT actor_id FROM sent_memory_persons").pluck().get()).toBe(kept);

		const preview = previewProjectRecordChange(
			db,
			move,
			evidence({
				localDeviceId: SELF,
				records: [],
				scopes: [scope("personal:ada"), scope("space-b")],
				memberships: [
					...[SELF, "phone", MIA].map((id) => member("personal:ada", id)),
					...[SELF, "studio"].map((id) => member("space-b", id)),
				],
			}),
		);

		const losers = preview.devices.filter((d) => d.access === "loses" && d.memories === 1);
		expect(losers.map((d) => d.device_id)).toEqual(lose);
		// Sync sends the copy to nobody, before or after the move, so no device gains it.
		expect(preview.devices.filter((d) => d.access === "gains" && d.memories)).toEqual([]);
		expect(sentToTom()).toEqual([]);
		// Without the kept claim the same page holds the copy, so the claim is what holds it back.
		if (state === "on") {
			db.exec("DELETE FROM sent_memory_persons");
			expect(sentToTom()).toEqual([idFrom(MIA)]);
		}
	});
});
