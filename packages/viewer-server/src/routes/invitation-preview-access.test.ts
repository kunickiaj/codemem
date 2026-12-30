import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	addTeam,
	adoptedCoordinator,
} from "../../../core/src/adopted-coordinator-test-fixture.js";
import { createApp } from "../index.js";

let directory: string;
let store: MemoryStore;
let coordinator: AdoptedCoordinator;

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "invite-preview-"));
	const config = join(directory, "config.json");
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_CONFIG", config);
	coordinator = await adoptedCoordinator({
		directory,
		groupId: "group-a",
		deviceIds: ["phone"],
		spaces: { "space-a": [], "space-b": [], "space-c": [] },
	});
	const { device, remoteUrl, adminSecret } = coordinator.target;
	writeFileSync(
		config,
		JSON.stringify({
			sync_coordinator_url: remoteUrl,
			sync_coordinator_admin_secret: adminSecret,
			sync_coordinator_group: "group-a",
		}),
	);
	vi.stubEnv("CODEMEM_KEYS_DIR", device.keysDir);
	store = new MemoryStore(device.dbPath);
	store.db
		.prepare(
			`INSERT INTO policy_teams(team_id, display_name, status, provenance, revision,
			 migration_state, idempotency_key, created_at, updated_at)
			 VALUES ('team-a', 'Team', 'active', 'test', 'r', 'user_managed', 'k', 'then', 'then')`,
		)
		.run();
});

afterEach(() => {
	store.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

async function ask(body: object) {
	const response = await createApp({ storeFactory: () => store }).request(
		"http://127.0.0.1:7337/api/sync/recipient-policy/v1/invites/preview",
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				host: "127.0.0.1:7337",
				origin: "http://127.0.0.1:7337",
			},
			body: JSON.stringify(body),
		},
	);
	return (await response.json()) as Record<string, unknown>;
}

const preview = (groupId?: string) =>
	ask({ kind: "team_member", policy_team_id: "team-a", group_id: groupId });

it("says that an admin adds access after an invitation to an adopted group", async () => {
	await expect(preview()).resolves.toMatchObject({ admin_adds_access: true });
});

it("doesn't say so for a group that isn't adopted", async () => {
	await expect(preview("group-open")).resolves.toMatchObject({ admin_adds_access: false });
});

it("still previews a Team whose group this device can't use", async () => {
	store.db
		.prepare(
			`INSERT INTO policy_team_coordinator_links(team_id, coordinator_id, group_id, source,
			 recorded_at) VALUES ('team-a', ?, 'group-elsewhere', 'test', 'then')`,
		)
		.run(coordinator.target.remoteUrl);

	await expect(preview()).resolves.toMatchObject({
		kind: "team_member",
		admin_adds_access: false,
		team_spaces: null,
	});
});

/** Shares the Spaces with the Team on the coordinator. */
const shareSpaces = (...scopeIds: string[]) =>
	addTeam(coordinator, { groupId: "group-a", teamId: "team-a", deviceId: "phone", scopeIds });

/** Files a Project into a Space, as an admin's change does. */
function file(projectName: string, scopeId: string) {
	coordinator.db
		.prepare("INSERT INTO coordinator_project_spaces VALUES ('group-a', ?, ?, '[]', 1, 'then')")
		.run(projectName, scopeId);
}

/** Changes the coordinator's answers to the reads whose path ends like this. */
function answerWith(ending: string, change: (response: Response) => Promise<Response> | Response) {
	const ask = coordinator.fetch.getMockImplementation();
	if (!ask) throw new Error("coordinator missing");
	coordinator.fetch.mockImplementation(async (url, init) => {
		const response = await ask(url, init);
		return new URL(url).pathname.endsWith(ending) ? change(response) : response;
	});
}

it("lists the Projects of the Team's Spaces, and no other Space", async () => {
	shareSpaces("space-b", "space-a");
	file("web", "space-a");
	file("api", "space-a");
	file("unrelated", "space-c");

	await expect(preview()).resolves.toMatchObject({
		team_spaces: [
			{ space_id: "space-a", name: "space-a", projects: ["api", "web"] },
			{ space_id: "space-b", name: "space-b", projects: [] },
		],
	});
});

it("leaves out an archived Space, which gives nobody access", async () => {
	shareSpaces("space-a", "space-b");
	coordinator.db
		.prepare("UPDATE coordinator_scopes SET status = 'archived' WHERE scope_id = 'space-b'")
		.run();

	const { team_spaces: spaces } = await preview();
	expect(spaces).toMatchObject([{ space_id: "space-a" }]);
	expect(spaces).toHaveLength(1);
});

it("says that a Team the coordinator doesn't know yet has no Spaces", async () => {
	await expect(preview()).resolves.toMatchObject({ team_spaces: [] });
});

it("doesn't say so for a Team that belongs to another group", async () => {
	coordinator.db.exec("INSERT INTO groups(group_id, created_at) VALUES ('group-b', 'then')");
	coordinator.db.exec(
		"INSERT INTO coordinator_team_group_bindings VALUES ('team-a', 'group-b', 'then', 'admin')",
	);
	await expect(preview()).resolves.toMatchObject({ admin_adds_access: true, team_spaces: null });
});

it.each([
	["the Team", "/teams/team-a/roster"],
	["the Spaces", "/scopes"],
	["the Projects", "/project-spaces"],
])("says that the list is missing when %s can't be read", async (_, ending) => {
	shareSpaces("space-a");
	file("web", "space-a");
	await preview();
	answerWith(ending, () => new Response("{}", { status: 503 }));

	await expect(preview()).resolves.toMatchObject({ admin_adds_access: true, team_spaces: null });
});

it.each([
	["a Space of the Team that isn't in the list", "/scopes", { items: [] }],
	["a Space without a status", "/scopes", { items: [{ scope_id: "space-a", label: "A" }] }],
	["a Project without a name", "/project-spaces", { items: [{ scope_id: "space-a" }] }],
	["a Project without a Space", "/project-spaces", { items: [{ project_name: "web" }] }],
])("doesn't show a short list for an answer with %s", async (_, ending, body) => {
	shareSpaces("space-a");
	file("web", "space-a");
	await preview();
	answerWith(ending, () => Response.json(body));

	await expect(preview()).resolves.toMatchObject({ admin_adds_access: true, team_spaces: null });
});

it("doesn't say that an unknown Team has no Spaces without a list of Spaces", async () => {
	await preview();
	answerWith("/scopes", () => Response.json({}));

	await expect(preview()).resolves.toMatchObject({ admin_adds_access: true, team_spaces: null });
});

it("says that the list is missing when the group's state can't be read", async () => {
	coordinator.fetch.mockRejectedValue(new Error("offline"));

	await expect(preview()).resolves.toMatchObject({ admin_adds_access: false, team_spaces: null });
});

it("lists no Spaces for a group that isn't adopted, or for an added device", async () => {
	coordinator.db.exec("INSERT INTO groups(group_id, created_at) VALUES ('group-open', 'then')");
	await expect(preview("group-open")).resolves.not.toHaveProperty("team_spaces");
	const body = { kind: "add_device", target_identity_id: store.actorId };
	const added = await ask(body);
	expect(added).toMatchObject({ kind: "add_device", admin_adds_access: true });
	expect(added).not.toHaveProperty("team_spaces");
});
