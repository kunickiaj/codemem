/*
 * An archived group takes one admin write: removing a device's access, which only ends it. An admin
 * needs that when this device refuses some access that unarchiving would give back.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	addTeam,
	openCoordinator,
} from "./adopted-coordinator-test-fixture.js";
import { coordinatorRevokeScopeMembershipAction } from "./coordinator-actions.js";
import { createCoordinatorApp } from "./coordinator-api.js";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import { deviceKey } from "./coordinator-device-headless-link-test-fixtures.js";
import { RECONCILIATION_EFFECT_ID_PREFIX } from "./coordinator-group-access-gate.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import { buildAuthHeaders } from "./sync-auth.js";

const GROUP = "group-1";
const SPACE = "scope-1";
const BASE = `/v1/admin/groups/${GROUP}`;
const AT_SPACE = `${BASE}/scopes/${SPACE}`;
const ROSTER = `${BASE}/teams/team-1/roster`;
const REVOKE = `POST ${AT_SPACE}/members/device-a/revoke`;

let directory: string;
let hosted: AdoptedCoordinator;

/** An open group with a Team, in which `device-a` has access to the one Space. */
async function open(name = "group") {
	hosted = await openCoordinator({
		directory: join(directory, name),
		groupId: GROUP,
		deviceIds: ["device-a", "device-b"],
		spaces: { [SPACE]: ["device-a"] },
	});
	addTeam(hosted, { groupId: GROUP, teamId: "team-1", deviceId: "device-a", scopeIds: [] });
	return hosted;
}

const archive = () =>
	hosted.db.prepare("UPDATE groups SET archived_at = 'then' WHERE group_id = ?").run(GROUP);

const remote = () => ({
	remoteUrl: hosted.target.remoteUrl,
	adminSecret: hosted.target.adminSecret,
});

const revoke = (effectId = "take-out") =>
	coordinatorRevokeScopeMembershipAction({
		...remote(),
		groupId: GROUP,
		scopeId: SPACE,
		deviceId: "device-a",
		effectId,
	});

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-archived-group-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

const device = deviceKey("device-new");
const project = { project_name: "p", scope_id: SPACE, approved_remotes: [], source_scope_ids: [] };
const reviewed = { expected_revision: null, reviewed_audience: [], reviewed_last_change: null };
const edit = { revision: 0, entries: [{ kind: "team", team_id: "team-1" }] };
const roster = {
	revision: 0,
	device_mode: "person_all_devices",
	member_identity_ids: ["device-a-person"],
	device_choices: [],
};
const commit = { digest: "x", admin_devices_upgraded: true };
const member = { group_id: GROUP, team_id: "team-1", identity_id: "device-a-person" };
const onDevice = { group_id: GROUP, device_id: "device-a" };
const REFUSED = "409 group_archived";
const SIGN_IN_UNAVAILABLE = "503 person_invitation_sign_in_unavailable";

/**
 * Every admin write route, with its answer for an archived group. Only the removal of access was
 * opened for archived groups. The others that answer something else did so before that.
 */
const WRITES: ReadonlyArray<readonly [route: string, body: object, answer: string]> = [
	[`POST ${BASE}/scopes`, { scope_id: "scope-new", label: "New" }, REFUSED],
	[`PATCH ${AT_SPACE}`, { label: "Renamed" }, REFUSED],
	[`POST ${AT_SPACE}/members`, { effect_id: "g1", device_id: "device-b" }, REFUSED],
	[
		"POST /v1/admin/invites",
		{
			group_id: GROUP,
			policy: "auto_admit",
			expires_at: "2099-01-01T00:00:00Z",
			coordinator_url: "https://coordinator.invalid",
		},
		REFUSED,
	],
	[
		"POST /v1/admin/person-invitations",
		{
			version: 1,
			group_id: GROUP,
			destination_kind: "space",
			destination_id: SPACE,
			intended_email: "invitee@example.test",
			expires_at: "2099-01-01T00:00:00.000Z",
		},
		SIGN_IN_UNAVAILABLE,
	],
	[
		"POST /v1/admin/person-invitations/copy",
		{ version: 1, group_id: GROUP, invitation_id: "missing-invitation" },
		SIGN_IN_UNAVAILABLE,
	],
	[
		"POST /v1/admin/person-invitations/cancel",
		{ version: 1, group_id: GROUP, invitation_id: "missing-invitation" },
		"404 invitation_not_found",
	],
	[`POST ${AT_SPACE}/audience/preview`, edit, REFUSED],
	[`POST ${AT_SPACE}/audience`, { ...edit, ...commit }, REFUSED],
	[
		`POST ${AT_SPACE}/audience/reviewed-projects`,
		{ ...edit, ...commit, reviewed_projects: [] },
		REFUSED,
	],
	[`POST ${AT_SPACE}/audience/give-back/preview`, {}, REFUSED],
	[
		`POST ${AT_SPACE}/audience/give-back`,
		{ revision: 0, device_ids: ["device-a"], ...commit },
		REFUSED,
	],
	[`POST ${AT_SPACE}/coordinator-id/preview`, { undo: false }, REFUSED],
	[`POST ${AT_SPACE}/coordinator-id`, { undo: false, digest: "x" }, REFUSED],
	[
		`POST ${BASE}/kept-access`,
		{
			identity_id: "person-1",
			reviewed_removal: 0,
			removal_seq: 1,
			entries: [
				{
					scope_id: SPACE,
					device_id: "device-a",
					key_fingerprint: "key",
					ownership_binding_id: null,
					membership_epoch: 1,
					audience_revision: 1,
				},
			],
		},
		REFUSED,
	],
	[`POST ${BASE}/adoption/preview`, { exports: [] }, REFUSED],
	[`POST ${BASE}/adoption`, { exports: [], digest: "x" }, REFUSED],
	[`POST ${ROSTER}/preview`, roster, REFUSED],
	[`POST ${ROSTER}`, { ...roster, ...commit }, REFUSED],
	[`POST ${ROSTER}/reviewed-projects`, { ...roster, ...commit, reviewed_projects: [] }, REFUSED],
	["POST /v1/admin/join-requests/approve", {}, "200 ok"],
	["POST /v1/admin/groups/unarchive", { group_id: GROUP }, "200 ok"],
	["POST /v1/admin/groups/archive", { group_id: GROUP }, "404 group_not_found_or_already_archived"],
	["POST /v1/admin/groups", { group_id: GROUP }, "200 ok"],
	["POST /v1/admin/groups/rename", { group_id: GROUP, display_name: "renamed" }, "200 ok"],
	[
		"POST /v1/admin/devices",
		{
			group_id: GROUP,
			device_id: device.deviceId,
			fingerprint: device.fingerprint,
			public_key: device.publicKey,
		},
		"200 ok",
	],
	["POST /v1/admin/devices/rename", { ...onDevice, display_name: "renamed" }, "200 ok"],
	["POST /v1/admin/devices/disable", onDevice, "200 ok"],
	["POST /v1/admin/devices/enable", onDevice, "200 ok"],
	["POST /v1/admin/devices/removal-preview", { device_ids: ["device-b"] }, "200 ok"],
	["POST /v1/admin/devices/remove", { group_id: GROUP, device_id: "device-b" }, "200 ok"],
	[
		"POST /v1/admin/devices/removal",
		{ device_ids: ["device-b"], expected_digest: "x" },
		"400 invalid_input",
	],
	["POST /v1/admin/devices/key-id-fill", {}, "200 ok"],
	["POST /v1/admin/join-requests/deny", {}, "200 ok"],
	["POST /v1/admin/team-group-bindings", { team_id: "team-2", group_id: GROUP }, "201 ok"],
	["POST /v1/admin/team-member-removals/preview", member, "409 group_not_adopted"],
	["POST /v1/admin/team-member-removals", member, "201 ok"],
	[
		`POST ${BASE}/project-spaces`,
		{ ...project, effect_id: "e1" },
		"409 project_space_older_members",
	],
	[
		`POST ${BASE}/project-spaces/reviewed`,
		{ ...project, ...reviewed, effect_id: "e2" },
		"409 project_space_audience_changed",
	],
	[
		`POST ${BASE}/project-spaces/reviewed-access`,
		{ ...project, ...reviewed, effect_id: "e3", reviewed_access_revisions: [] },
		"409 project_space_audience_changed",
	],
	[
		"POST /v1/admin/invites/revoke",
		{ group_id: GROUP, invite_id: "invite-x" },
		"404 invite_not_found",
	],
	["POST /v1/admin/invite-tokens/lookup-floor", { min_serving_lookup_version: 1 }, "200 ok"],
	["POST /v1/admin/invite-tokens/digests", {}, "200 ok"],
	["POST /v1/admin/invite-tokens/seal", {}, "200 ok"],
	["POST /v1/admin/bootstrap-grants/revoke", { grant_id: "grant-x" }, "404 grant_not_found"],
	[
		"POST /v1/admin/legacy-team-completions",
		{ group_id: GROUP, manifest: {} },
		"400 completion_manifest_invalid",
	],
	["POST /v1/admin/legacy-team-completions/query", { group_ids: [GROUP] }, "200 ok"],
	[REVOKE, { effect_id: "r1" }, "200 ok"],
];

/** The route's template, so that the list above can be compared with the app's routes. */
const template = (route: string) =>
	route
		.replace(ROSTER, `${BASE}/teams/:team_id/roster`)
		.replace(AT_SPACE, `${BASE}/scopes/:scope_id`)
		.replace(BASE, "/v1/admin/groups/:group_id")
		.replace("/members/device-a/revoke", "/members/:device_id/revoke");

async function answerOf(route: string, body: object) {
	const [method = "", path = ""] = route.split(" ");
	const url = `${hosted.target.remoteUrl}${path}`;
	const bodyBytes = Buffer.from(JSON.stringify(body));
	const headers = {
		...buildAuthHeaders({ ...hosted.target.device, method, url, bodyBytes }),
		"X-Codemem-Coordinator-Admin": hosted.target.adminSecret,
	};
	const response = await fetch(url, { method, headers, body: bodyBytes });
	const { error = "ok" } = (await response.json()) as { error?: string };
	return `${response.status} ${error}`;
}

/** Asks to join as two new devices, and returns the IDs of their pending requests. */
async function joinRequests() {
	const headers = { "X-Codemem-Coordinator-Admin": hosted.target.adminSecret };
	const post = async (path: string, body: object) => {
		const url = `${hosted.target.remoteUrl}${path}`;
		const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
		return (await response.json()) as { request_id: string; payload: { token: string } };
	};
	const { payload } = await post("/v1/admin/invites", {
		group_id: GROUP,
		policy: "approval_required",
		expires_at: "2099-01-01T00:00:00Z",
		coordinator_url: hosted.target.remoteUrl,
	});
	const ids: string[] = [];
	for (const key of [deviceKey("device-joining"), deviceKey("device-denied")]) {
		const joined = await post("/v1/join", {
			token: payload.token,
			device_id: key.deviceId,
			public_key: key.publicKey,
			fingerprint: key.fingerprint,
		});
		ids.push(joined.request_id);
	}
	return ids;
}

/** The coordinator limits how many admin requests it takes in a minute. */
const REQUESTS_PER_COORDINATOR = 15;

/** Sends each request to an archived group, and returns the answer of each route. */
async function answersWhileArchived() {
	const answers: Record<string, string> = {};
	// Unarchive last: it ends the archived state that the others are asked in.
	const order = [...WRITES].sort(
		([a], [b]) => Number(a.includes("unarchive")) - Number(b.includes("unarchive")),
	);
	let ids: string[] = [];
	for (const [index, [route, body]] of order.entries()) {
		if (index % REQUESTS_PER_COORDINATOR === 0) {
			await open(`batch-${index}`);
			ids = await joinRequests();
			archive();
		}
		const [approved, denied] = ids;
		const request = route.includes("join-requests/approve") ? approved : denied;
		const sent = route.includes("join-requests") ? { request_id: request } : body;
		answers[route] = await answerOf(route, sent);
	}
	return answers;
}

describe("an archived group's admin writes", () => {
	it("lists every admin write route", () => {
		const { store } = setupStore("SQLite");
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "s", now: () => new Date().toISOString() },
			requestVerifier: async () => true,
		});
		const routes = app.routes
			.filter(
				({ method, path }) => method !== "GET" && method !== "ALL" && path.startsWith("/v1/admin"),
			)
			.map(({ method, path }) => `${method} ${path}`);

		expect(new Set(WRITES.map(([route]) => template(route)))).toEqual(new Set(routes));
	});

	it("takes the removal of access, and refuses what it refused before", async () => {
		expect(await answersWhileArchived()).toEqual(
			Object.fromEntries(WRITES.map(([route, , answer]) => [route, answer])),
		);
	}, 20_000);

	/** What the removal left behind, without the times. */
	const effects = () =>
		[
			"coordinator_scope_memberships",
			"coordinator_scope_membership_audit_log",
			"coordinator_scope_membership_effect_receipts",
		].map((table) =>
			(hosted.db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all() as object[]).map((row) =>
				Object.fromEntries(
					Object.entries(row).filter(([column]) => !/_at$|_id$|_json$/u.test(column)),
				),
			),
		);

	it.each(["open", "frozen", "adopted"] as const)(
		"removes access from an archived %s group as from an active one",
		async (state) => {
			const outcomes = [];
			for (const archived of [false, true]) {
				await open(`${state}-${archived}`);
				if (state !== "open")
					await closeGroup(
						async (sql, ...values) => hosted.db.prepare(sql).run(...values),
						GROUP,
						state,
					);
				if (archived) archive();
				// The background job's removal follows the group's state, and an admin's doesn't.
				const job = await revoke(`${RECONCILIATION_EFFECT_ID_PREFIX}:1`).then(
					String,
					(error: Error) => error.message,
				);
				const admin = await revoke("admin-1").then(String, (error: Error) => error.message);
				outcomes.push({ job, admin, effects: effects() });
			}

			expect(outcomes[1]).toEqual(outcomes[0]);
			expect(outcomes[1]?.admin).toBe("true");
			expect(outcomes[1]?.job.includes("scope_membership_managed")).toBe(state === "adopted");
		},
	);

	it("refuses a wrong admin secret", async () => {
		await open();
		archive();
		hosted.target = { ...hosted.target, adminSecret: "wrong" };

		await expect(revoke()).rejects.toThrow();

		expect(hosted.membersOf(SPACE)).toEqual(["device-a"]);
	});

	it("asks to update a coordinator that refuses the removal", async () => {
		await open();
		hosted.fetch.mockResolvedValue(Response.json({ error: "group_archived" }, { status: 409 }));

		await expect(revoke()).rejects.toThrow("Nothing was removed.");
	});
});
