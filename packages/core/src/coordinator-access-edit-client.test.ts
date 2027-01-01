import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	coordinatorCommitSpaceAudienceAction,
	coordinatorCommitSpaceAudienceWithProjectsAction,
	coordinatorCommitTeamRosterAction,
	coordinatorCommitTeamRosterWithProjectsAction,
	coordinatorPreviewSpaceAudienceAction,
	coordinatorPreviewTeamRosterAction,
	coordinatorReadSpaceAudienceAction,
	coordinatorReadTeamRosterAction,
} from "./coordinator-access-edit-client.js";
import { createCoordinatorApp } from "./coordinator-api.js";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import { deviceKey } from "./coordinator-device-headless-link-test-fixtures.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import { type AccessAdminTarget, signedAdminRequest } from "./coordinator-signed-admin-request.js";
import { connect } from "./db.js";
import { verifySignature } from "./sync-auth.js";
import { ensureDeviceIdentity } from "./sync-identity.js";
import { initTestSchema } from "./test-utils.js";

const SECRET = "fixture-admin";
const GROUP = "group a/1";
const TEAM = "team b/1";
const SPACE = "space-1";
const space = { groupId: GROUP, scopeId: SPACE };
const team = { groupId: GROUP, teamId: TEAM };

let directory: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-access-client-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

/** An admin device's target, with a key and store of its own. */
function adminDevice(): { target: AccessAdminTarget; publicKey: string; fingerprint: string } {
	const dbPath = join(directory, "device.sqlite");
	const keysDir = join(directory, "keys");
	const db = connect(dbPath);
	try {
		initTestSchema(db);
		const [deviceId, fingerprint] = ensureDeviceIdentity(db, { keysDir });
		const publicKey = db.prepare("SELECT public_key FROM sync_device").pluck().get() as string;
		return {
			target: {
				remoteUrl: "https://coordinator.invalid",
				adminSecret: SECRET,
				device: { deviceId, dbPath, keysDir },
			},
			publicKey,
			fingerprint,
		};
	} finally {
		db.close();
	}
}

/**
 * A coordinator with an adopted group. The Space's audience names a Team without a roster, and the
 * `member` device has access from before.
 */
async function coordinator() {
	const { store, db } = setupStore("SQLite");
	vi.spyOn(store, "close").mockResolvedValue();
	const app = createCoordinatorApp({
		storeFactory: () => store,
		runtime: { adminSecret: () => SECRET, now: () => new Date().toISOString() },
		requestVerifier: async (input) =>
			verifySignature({ ...input, bodyBytes: Buffer.from(input.bodyBytes) }),
	});
	const admin = adminDevice();
	const member = deviceKey("member");
	await store.createGroup(GROUP);
	await store.enrollDevice(GROUP, {
		deviceId: admin.target.device.deviceId,
		publicKey: admin.publicKey,
		fingerprint: admin.fingerprint,
	});
	await store.enrollDevice(GROUP, member);
	await store.createScope({
		scopeId: SPACE,
		label: "Space",
		groupId: GROUP,
		coordinatorId: "coordinator",
	});
	await store.grantScopeMembership({
		scopeId: SPACE,
		deviceId: member.deviceId,
		effectId: "grant",
	});
	const run = async (sql: string, ...values: string[]) => db.prepare(sql).run(...values);
	await closeGroup(run, GROUP, "adopted");
	await run("INSERT INTO coordinator_managed_scopes VALUES (?, 'coordinator', ?, 1)", SPACE, GROUP);
	await run(
		`INSERT INTO coordinator_team_group_bindings (team_id, group_id, bound_at, source)
		 VALUES (?, ?, 'then', 'admin')`,
		TEAM,
		GROUP,
	);
	await run(
		"INSERT INTO coordinator_space_audience_entries VALUES (?, 'team', ?, NULL, NULL)",
		SPACE,
		TEAM,
	);
	vi.stubGlobal("fetch", (url: string, init: RequestInit) => app.request(url, init));
	const members = () =>
		db
			.prepare(
				"SELECT device_id || ' ' || status FROM coordinator_scope_memberships ORDER BY device_id",
			)
			.pluck()
			.all();
	return { ...admin, member, members, db };
}

const memberEntry = (member: ReturnType<typeof deviceKey>) => ({
	kind: "device" as const,
	deviceId: member.deviceId,
	keyFingerprint: member.fingerprint,
	ownershipBindingId: null,
});

describe("against a coordinator", () => {
	it("reads, previews and commits a Space's audience", async () => {
		const { target, member, members } = await coordinator();
		const read = await coordinatorReadSpaceAudienceAction(target, space);
		expect(read).toMatchObject({
			...space,
			coordinatorId: "coordinator",
			revision: 1,
			entries: [{ kind: "team", teamId: TEAM }],
			members: [{ deviceId: member.deviceId, status: "active", current: true }],
		});

		const edit = { ...space, revision: read.revision, entries: [memberEntry(member)] };
		const preview = await coordinatorPreviewSpaceAudienceAction(target, edit);
		expect(preview).toMatchObject({ revision: 1, unchanged: [member.deviceId], loses: [] });

		const reviewed = { ...edit, digest: preview.digest, adminDevicesUpgraded: true };
		await expect(coordinatorCommitSpaceAudienceAction(target, reviewed)).rejects.toMatchObject({
			status: 409,
			code: "codemem_update_required",
			mayHaveApplied: false,
		});
		const listed = { ...reviewed, reviewedProjects: [] };
		const commit = await coordinatorCommitSpaceAudienceWithProjectsAction(target, listed);
		expect(commit).toMatchObject({ revision: 2, entries: edit.entries });
		expect(commit.commitId).toBeTruthy();
		expect(members()).toEqual(["member active"]);

		await expect(
			coordinatorCommitSpaceAudienceWithProjectsAction(target, listed),
		).rejects.toMatchObject({
			status: 409,
			code: "audience_revision_conflict",
			mayHaveApplied: false,
		});
	});

	it("saves a Space's audience only while its Project records are the reviewed ones", async () => {
		const { target, member, members, db } = await coordinator();
		const file = (name: string) =>
			db
				.prepare("INSERT INTO coordinator_project_spaces VALUES (?, ?, ?, '[]', 3, 'then')")
				.run(GROUP, name, SPACE);
		file("garden");
		const edit = { ...space, revision: 1, entries: [memberEntry(member)] };
		const preview = await coordinatorPreviewSpaceAudienceAction(target, edit);
		expect(preview.projects).toEqual([{ projectName: "garden", revision: 3 }]);
		const reviewed = {
			...edit,
			digest: preview.digest,
			adminDevicesUpgraded: true,
			reviewedProjects: preview.projects ?? [],
		};

		file("orchard");
		await expect(
			coordinatorCommitSpaceAudienceWithProjectsAction(target, reviewed),
		).rejects.toMatchObject({
			status: 409,
			code: "audience_projects_changed",
			mayHaveApplied: false,
		});
		db.prepare("DELETE FROM coordinator_project_spaces WHERE project_name = 'orchard'").run();

		const saved = await coordinatorCommitSpaceAudienceWithProjectsAction(target, reviewed);
		expect(saved).toMatchObject({ revision: 2, entries: edit.entries });
		expect(members()).toEqual(["member active"]);
	});

	it("reads, previews and commits a Team's roster", async () => {
		const { target, member, members, db } = await coordinator();
		db.prepare("UPDATE enrolled_devices SET identity_id = 'person' WHERE device_id = ?").run(
			member.deviceId,
		);
		db.prepare(
			`INSERT INTO coordinator_device_ownership_bindings
			 (device_id, key_id, identity_id, coordinator_id, binding_id, provenance, source_ref, bound_at)
			 SELECT device_id, key_id, 'person', 'coordinator', 'binding', 'owner_enrollment',
			  'source', 'then' FROM enrolled_devices WHERE device_id = ?`,
		).run(member.deviceId);
		const read = await coordinatorReadTeamRosterAction(target, team);
		expect(read).toMatchObject({ ...team, revision: 0, contents: null, scopeIds: [SPACE] });
		expect(read.devices).toContainEqual({
			deviceId: member.deviceId,
			identityId: "person",
			enabled: true,
			keyFingerprint: member.fingerprint,
			ownershipBindingId: "binding",
		});

		const contents = {
			deviceMode: "person_all_devices" as const,
			memberIdentityIds: ["person"],
			deviceChoices: [
				{
					deviceId: member.deviceId,
					ownershipBindingId: "binding",
					keyFingerprint: member.fingerprint,
					decision: "included" as const,
				},
			],
		};
		const edit = { ...team, revision: 0, contents };
		const preview = await coordinatorPreviewTeamRosterAction(target, edit);
		expect(preview).toMatchObject({
			addedIdentityIds: ["person"],
			scopes: [{ scopeId: SPACE, unchanged: [member.deviceId] }],
		});
		expect(preview.warnings.map(({ code }) => code)).toContain("people_leave_only_by_removal");

		expect(preview.projects).toEqual([{ scopeId: SPACE, projects: [] }]);
		const reviewed = { ...edit, digest: preview.digest, adminDevicesUpgraded: true };
		await expect(coordinatorCommitTeamRosterAction(target, reviewed)).rejects.toMatchObject({
			status: 409,
			code: "codemem_update_required",
			mayHaveApplied: false,
		});
		const commit = await coordinatorCommitTeamRosterWithProjectsAction(target, {
			...reviewed,
			reviewedProjects: preview.projects ?? [],
		});
		expect(commit).toMatchObject({ revision: 1, contents });
		expect(members()).toEqual(["member active"]);
	});
});

describe("a roster save against a coordinator", () => {
	it("saves a Team's roster only while the Spaces' Project records are the reviewed ones", async () => {
		const { target, db } = await coordinator();
		const file = (name: string) =>
			db
				.prepare("INSERT INTO coordinator_project_spaces VALUES (?, ?, ?, '[]', 3, 'then')")
				.run(GROUP, name, SPACE);
		file("garden");
		const contents = {
			deviceMode: "person_all_devices" as const,
			memberIdentityIds: [],
			deviceChoices: [],
		};
		const edit = { ...team, revision: 0, contents };
		const preview = await coordinatorPreviewTeamRosterAction(target, edit);
		expect(preview.projects).toEqual([
			{ scopeId: SPACE, projects: [{ projectName: "garden", revision: 3 }] },
		]);
		const reviewed = {
			...edit,
			digest: preview.digest,
			adminDevicesUpgraded: true,
			reviewedProjects: preview.projects ?? [],
		};

		file("orchard");
		await expect(
			coordinatorCommitTeamRosterWithProjectsAction(target, reviewed),
		).rejects.toMatchObject({
			status: 409,
			code: "audience_projects_changed",
			scopeId: SPACE,
			mayHaveApplied: false,
		});
		db.prepare("DELETE FROM coordinator_project_spaces WHERE project_name = 'orchard'").run();

		const saved = await coordinatorCommitTeamRosterWithProjectsAction(target, reviewed);
		expect(saved).toMatchObject({ revision: 1, contents });
	});
});

const edit = { ...space, revision: 1, entries: [] };
const reviewed = { ...edit, digest: "digest", adminDevicesUpgraded: false };

const change = {
	group_id: GROUP,
	scope_id: SPACE,
	revision: 2,
	entries: [],
	gains: [],
	loses: [],
	lost_access: [],
	unchanged: [],
	stays_removed: [],
	without_access: [],
	denied_for_good: [],
	account_changed: [],
	digest: "digest",
	commit_id: "commit",
};

/** Answers every request with this, echoing the nonce unless the answer names one. */
function answer(body: object, status = 200) {
	const fetch = vi.fn(async (_url: string, init: RequestInit) => {
		const nonce = new Headers(init.headers).get("X-Opencode-Nonce");
		return Response.json({ request_nonce: nonce, ...body }, { status });
	});
	vi.stubGlobal("fetch", fetch);
	return fetch;
}

describe("answers that can't be trusted", () => {
	it("accepts the answer that the other cases change", async () => {
		const { target } = adminDevice();
		answer(change);
		await expect(coordinatorCommitSpaceAudienceAction(target, reviewed)).resolves.toMatchObject({
			revision: 2,
			commitId: "commit",
		});
	});

	it.each([
		["another request's nonce", { request_nonce: "other" }],
		["another group", { group_id: "other" }],
		["another Space", { scope_id: "other" }],
		["another plan", { digest: "other" }],
		["a revision that isn't the next one", { revision: 1 }],
		["a missing list", { loses: undefined }],
	])("rejects %s and says the commit may be saved", async (_name, difference) => {
		const { target } = adminDevice();
		answer({ ...change, ...difference });
		await expect(coordinatorCommitSpaceAudienceAction(target, reviewed)).rejects.toMatchObject({
			status: 200,
			code: "coordinator_response_invalid",
			mayHaveApplied: true,
		});
	});

	it.each([
		["a server error", 503, { error: "audience_unavailable" }, "audience_unavailable", true],
		["an unknown error", 500, { error: "secret text" }, "coordinator_unavailable", true],
		["a refusal", 409, { error: "audience_plan_changed" }, "audience_plan_changed", false],
		["an older coordinator", 404, { error: "Not found" }, "coordinator_unavailable", true],
	])("keeps the status of %s", async (_name, status, body, code, mayHaveApplied) => {
		const { target } = adminDevice();
		answer(body, status);
		await expect(coordinatorCommitSpaceAudienceAction(target, reviewed)).rejects.toMatchObject({
			status,
			code,
			mayHaveApplied,
		});
		await expect(coordinatorPreviewSpaceAudienceAction(target, edit)).rejects.toMatchObject({
			status,
			mayHaveApplied: false,
		});
	});

	it("keeps the 404 of a coordinator without the Project check", async () => {
		const { target } = adminDevice();
		const fetch = vi.fn(async () => new Response("404 Not Found", { status: 404 }));
		vi.stubGlobal("fetch", fetch);
		await expect(
			coordinatorCommitSpaceAudienceWithProjectsAction(target, {
				...reviewed,
				reviewedProjects: [],
			}),
		).rejects.toMatchObject({ status: 404, code: "coordinator_unavailable" });
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("reports the Space and subject that a refusal names", async () => {
		const { target } = adminDevice();
		answer(
			{
				error: "audience_evidence_incomplete",
				scope_id: SPACE,
				problem: "device_changed",
				subject_id: "device",
			},
			409,
		);
		await expect(
			coordinatorPreviewTeamRosterAction(target, {
				...team,
				revision: 0,
				contents: {
					deviceMode: "person_all_devices",
					memberIdentityIds: [],
					deviceChoices: [],
				},
			}),
		).rejects.toMatchObject({ scopeId: SPACE, problem: "device_changed", subjectId: "device" });
	});

	it("reports the Space that an adoption can't use", async () => {
		const { target } = adminDevice();
		answer({ error: "space_unusable", scope_id: SPACE }, 409);
		const options = { errorCodes: ["space_unusable"] };
		await expect(
			signedAdminRequest(target, "POST", "/v1/admin/x", {}, options),
		).rejects.toMatchObject({ status: 409, code: "space_unusable", scopeId: SPACE });
	});

	it("says that a commit without an answer may be saved", async () => {
		const { target } = adminDevice();
		vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
		await expect(coordinatorCommitSpaceAudienceAction(target, reviewed)).rejects.toMatchObject({
			status: 0,
			code: "coordinator_unavailable",
			mayHaveApplied: true,
		});
		await expect(coordinatorReadSpaceAudienceAction(target, space)).rejects.toMatchObject({
			status: 0,
			mayHaveApplied: false,
		});
	});

	it("sends nothing to a URL that may not have the admin secret", async () => {
		const { target } = adminDevice();
		const fetch = answer(change);
		const remoteUrl = "http://coordinator.invalid";
		await expect(
			coordinatorCommitSpaceAudienceAction({ ...target, remoteUrl }, reviewed),
		).rejects.not.toHaveProperty("mayHaveApplied");
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("the addresses of the invitations that a save cancels", () => {
	const cancelled = { checked: true, cancelled: 2, may_be_others: false };
	const saved = (invitations: object) => {
		const { target } = adminDevice();
		answer({ ...change, invitations });
		return coordinatorCommitSpaceAudienceAction(target, reviewed);
	};

	it.each([
		["each address", ["a@example.test", "b@example.test"]],
		["fewer than were cancelled", ["a@example.test"]],
	])("passes on %s", async (_name, addresses) => {
		await expect(saved({ ...cancelled, addresses })).resolves.toMatchObject({
			invitations: { cancelled: 2, addresses },
		});
	});

	it("passes on only the count from an older coordinator", async () => {
		const { invitations } = await saved(cancelled);

		expect(invitations).toEqual({ checked: true, cancelled: 2, mayBeOthers: false });
	});

	it.each([
		["more addresses than invitations", ["a@b.test", "c@d.test", "e@f.test"]],
		["an empty address", [""]],
		["something that isn't an address", [1]],
		["something that isn't a list", "a@example.test"],
	])("doesn't trust %s", async (_name, addresses) => {
		await expect(saved({ ...cancelled, addresses })).rejects.toMatchObject({
			code: "coordinator_response_invalid",
		});
	});
});

describe("roster answers that can't be trusted", () => {
	const rosterEdit = {
		...team,
		revision: 0,
		contents: {
			deviceMode: "person_all_devices" as const,
			memberIdentityIds: [],
			deviceChoices: [],
		},
	};
	const rosterChange = {
		group_id: GROUP,
		team_id: TEAM,
		revision: 0,
		device_mode: "person_all_devices",
		member_identity_ids: [],
		device_choices: [],
		added_identity_ids: [],
		scopes: [{ ...change, scope_id: SPACE, needs_review: [] }],
		archived_scope_ids: [],
		digest: "digest",
		warnings: [],
		needs_upgrade_confirmation: false,
	};

	it("takes a roster preview without Project lists as coming from an older coordinator", async () => {
		const { target } = adminDevice();
		answer(rosterChange);
		await expect(coordinatorPreviewTeamRosterAction(target, rosterEdit)).resolves.toMatchObject({
			projects: null,
		});
	});

	it.each([
		["leave a Space out", []],
		["name another Space", [{ scope_id: "other", projects: [] }]],
		["name a Space twice", [0, 1].map(() => ({ scope_id: SPACE, projects: [] }))],
		["hold a record without a revision", [{ scope_id: SPACE, projects: [{ project_name: "a" }] }]],
	])("rejects a roster preview whose Project lists %s", async (_name, projects) => {
		const { target } = adminDevice();
		answer({ ...rosterChange, projects });
		await expect(coordinatorPreviewTeamRosterAction(target, rosterEdit)).rejects.toMatchObject({
			code: "coordinator_response_invalid",
		});
	});

	it("keeps the 404 of a coordinator without the Project check on a roster save", async () => {
		const { target } = adminDevice();
		const fetch = vi.fn(async () => new Response("404 Not Found", { status: 404 }));
		vi.stubGlobal("fetch", fetch);
		await expect(
			coordinatorCommitTeamRosterWithProjectsAction(target, {
				...rosterEdit,
				digest: "digest",
				adminDevicesUpgraded: false,
				reviewedProjects: [],
			}),
		).rejects.toMatchObject({ status: 404, code: "coordinator_unavailable" });
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});

describe("previews from an older coordinator", () => {
	it("takes a preview without Teams as coming from an older coordinator", async () => {
		const { target } = adminDevice();
		const notes = { warnings: [], needs_upgrade_confirmation: false };
		const preview = () => coordinatorPreviewSpaceAudienceAction(target, edit);
		answer({ ...change, ...notes });
		await expect(preview()).resolves.toMatchObject({ teams: null });
		answer({ ...change, ...notes, teams: [{ team_id: "team-a", roster: null }] });
		await expect(preview()).resolves.toMatchObject({ teams: [{ teamId: "team-a", roster: null }] });
	});

	it.each([
		["an ID", { roster: null }],
		["a roster", { team_id: "team-a" }],
		["a whole roster", { team_id: "team-a", roster: { device_mode: "person_all_devices" } }],
	])("rejects a preview with a Team without %s", async (_what, team) => {
		const { target } = adminDevice();
		answer({ ...change, warnings: [], needs_upgrade_confirmation: false, teams: [team] });
		await expect(coordinatorPreviewSpaceAudienceAction(target, edit)).rejects.toMatchObject({
			code: "coordinator_response_invalid",
		});
	});

	it("takes a preview without a Project list as coming from an older coordinator", async () => {
		const { target } = adminDevice();
		const notes = { warnings: [], needs_upgrade_confirmation: false };
		answer({ ...change, ...notes });
		await expect(coordinatorPreviewSpaceAudienceAction(target, edit)).resolves.toMatchObject({
			projects: null,
		});
		answer({ ...change, ...notes, projects: [{ project_name: "garden" }] });
		await expect(coordinatorPreviewSpaceAudienceAction(target, edit)).rejects.toMatchObject({
			code: "coordinator_response_invalid",
		});
	});
});

describe("requests and refusals", () => {
	it.each(["v1/admin/groups", ".evil.invalid/x", "@evil.invalid/x", "//evil.invalid/x"])(
		"sends nothing for the path %s",
		async (path) => {
			const { target } = adminDevice();
			const fetch = answer({});
			await expect(signedAdminRequest(target, "GET", path, undefined)).rejects.toThrow(
				"Coordinator route path required.",
			);
			expect(fetch).not.toHaveBeenCalled();
		},
	);

	it("keeps the status when the answer breaks off after it", async () => {
		const { target } = adminDevice();
		const broken = new ReadableStream({
			start: (controller) => controller.error(new Error("connection reset")),
		});
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(broken, { status: 200 })));
		await expect(coordinatorCommitSpaceAudienceAction(target, reviewed)).rejects.toMatchObject({
			status: 200,
			mayHaveApplied: true,
		});
	});

	it("doesn't take a refusal of another request as proof that nothing was saved", async () => {
		const { target } = adminDevice();
		answer({ error: "audience_plan_changed", request_nonce: "other" }, 409);
		await expect(coordinatorCommitSpaceAudienceAction(target, reviewed)).rejects.toMatchObject({
			status: 409,
			code: "coordinator_response_invalid",
			mayHaveApplied: true,
		});
	});

	it.each([
		["an unknown error", "something_else", "device_changed", "device"],
		["remote text", "audience_evidence_incomplete", "Bearer secret value", "a\nb"],
		["overlong text", "audience_evidence_incomplete", "x".repeat(65), "x".repeat(257)],
	])("keeps the details of %s out of the error", async (_name, error, problem, subject) => {
		const { target } = adminDevice();
		answer({ error, problem, subject_id: subject, scope_id: subject }, 409);
		const failure = await coordinatorPreviewSpaceAudienceAction(target, edit).catch((e) => e);
		expect(failure.problem).toBeUndefined();
		if (error === "something_else" || subject !== "device") {
			expect(failure.subjectId).toBeUndefined();
			expect(failure.scopeId).toBeUndefined();
		}
	});

	it.each([
		["a refusal that names no details", "audience_plan_changed", "device_changed"],
		["a problem that isn't one of the coordinator's", "audience_evidence_incomplete", "hunter_two"],
	])("keeps no unlisted text from %s", async (_name, error, problem) => {
		const { target } = adminDevice();
		const unlisted = error === "audience_plan_changed" ? "printable-secret" : undefined;
		answer(
			{ error, problem, subject_id: unlisted, scope_id: unlisted, message: "printable-secret" },
			409,
		);
		const failure = await coordinatorPreviewSpaceAudienceAction(target, edit).catch((e) => e);
		expect(failure.code).toBe(error);
		expect(JSON.stringify({ ...failure, text: failure.message })).not.toContain("printable-secret");
		expect([failure.problem, failure.subjectId, failure.scopeId]).toEqual([
			undefined,
			undefined,
			undefined,
		]);
	});

	it.each(["device_disabled", "device_removed", "device_revoked"])(
		"reports the refused signer %s",
		async (error) => {
			const { target } = adminDevice();
			answer({ error, request_nonce: undefined }, 403);
			await expect(coordinatorCommitSpaceAudienceAction(target, reviewed)).rejects.toMatchObject({
				status: 403,
				code: error,
				mayHaveApplied: false,
			});
		},
	);
});

/** What the coordinator says about a device that lost the Space. */
const phone = {
	device_id: "phone",
	identity_id: null,
	owner_identity_id: null,
	key_fingerprint: "key",
	ownership_binding_id: null,
	ended_at: "then",
	recorded_as: null,
	reasons: [],
	earlier_key_fingerprint: null,
	removal: null,
	team_removals: [],
};

describe("devices that an edit adds back", () => {
	it("rejects an answer that adds back another device than the edit names", async () => {
		const { target } = adminDevice();
		const named = { ...reviewed, returningDeviceIds: ["phone"] };
		answer({ ...change, returning: [phone], can_return: [] });
		await expect(coordinatorCommitSpaceAudienceAction(target, named)).resolves.toMatchObject({
			returning: [{ deviceId: "phone" }],
		});
		for (const returning of [[], [phone, phone], [{ ...phone, device_id: "tablet" }], undefined]) {
			answer({ ...change, returning, can_return: [] });
			await expect(coordinatorCommitSpaceAudienceAction(target, named)).rejects.toMatchObject({
				code: "coordinator_response_invalid",
			});
		}
	});

	it("rejects a Team's answer that adds a device back to another Space than named", async () => {
		const { target } = adminDevice();
		const contents = { deviceMode: "person_all_devices", memberIdentityIds: [], deviceChoices: [] };
		const names = [{ scopeId: SPACE, deviceId: "phone" }];
		const named = { ...team, revision: 1, contents, returningDevices: names } as const;
		const scope = (scope_id: string, returning: object[]) => ({
			...{ ...change, scope_id, returning },
			...{ can_return: [], needs_review: [] },
		});
		const roster = (...scopes: object[]) => ({
			...{ group_id: GROUP, team_id: TEAM, revision: 1, digest: "digest", scopes },
			...{ device_mode: "person_all_devices", member_identity_ids: [], device_choices: [] },
			...{ added_identity_ids: [], archived_scope_ids: [], warnings: [] },
			needs_upgrade_confirmation: false,
		});
		answer(roster(scope(SPACE, [phone]), scope("other", [])));
		await expect(coordinatorPreviewTeamRosterAction(target, named)).resolves.toMatchObject({
			scopes: [{ returning: [{ deviceId: "phone" }] }, { returning: [] }],
		});
		for (const scopes of [
			[scope(SPACE, []), scope("other", [phone])],
			[scope(SPACE, [phone]), scope("other", [phone])],
			[scope("other", [])],
		]) {
			answer(roster(...scopes));
			await expect(coordinatorPreviewTeamRosterAction(target, named)).rejects.toMatchObject({
				code: "coordinator_response_invalid",
			});
		}
	});

	it.each([
		["a device that can't return", 409, "device_not_returnable", { subjectId: "phone" }],
		["a wrong clock", 503, "coordinator_clock_wrong", {}],
	])("knows that nothing was saved because of %s", async (_name, status, code, detail) => {
		const { target } = adminDevice();
		answer({ error: code, subject_id: "phone" }, status);
		await expect(coordinatorCommitSpaceAudienceAction(target, reviewed)).rejects.toMatchObject({
			...{ code, mayHaveApplied: false },
			...detail,
		});
	});
});
