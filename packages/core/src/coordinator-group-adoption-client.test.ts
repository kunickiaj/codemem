import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RefusalExport } from "./adoption-refusal-export.js";
import { createCoordinatorApp } from "./coordinator-api.js";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import { deviceKey } from "./coordinator-device-headless-link-test-fixtures.js";
import {
	coordinatorCommitGroupAdoptionAction,
	coordinatorPreviewGroupAdoptionAction,
} from "./coordinator-group-adoption-client.js";
import { connect } from "./db.js";
import { verifySignature } from "./sync-auth.js";
import { ensureDeviceIdentity } from "./sync-identity.js";
import { initTestSchema } from "./test-utils.js";

const SECRET = "fixture-admin";
const GROUP = "group a/1";
const URL_OF_COORDINATOR = "https://coordinator.invalid";
const TEAM = "team-a";

let directory: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-adoption-client-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

/** An open group with two Spaces, in each of which `kept` and `excluded` have access. */
async function coordinator() {
	const { store } = setupStore("SQLite");
	vi.spyOn(store, "close").mockResolvedValue();
	const app = createCoordinatorApp({
		storeFactory: () => store,
		spaceCoordinatorId: URL_OF_COORDINATOR,
		runtime: { adminSecret: () => SECRET, now: () => new Date().toISOString() },
		requestVerifier: async (input) =>
			verifySignature({ ...input, bodyBytes: Buffer.from(input.bodyBytes) }),
	});
	vi.stubGlobal("fetch", (url: string, init: RequestInit) => app.request(url, init));

	const device = { dbPath: join(directory, "device.sqlite"), keysDir: join(directory, "keys") };
	const db = connect(device.dbPath);
	initTestSchema(db);
	const [deviceId, fingerprint] = ensureDeviceIdentity(db, { keysDir: device.keysDir });
	const publicKey = db.prepare("SELECT public_key FROM sync_device").pluck().get() as string;
	db.close();

	await store.createGroup(GROUP);
	await store.enrollDevice(GROUP, { deviceId, publicKey, fingerprint });
	const members = [deviceKey("kept"), deviceKey("excluded")];
	for (const member of members) await store.enrollDevice(GROUP, member);
	for (const scopeId of ["space-1", "space-2"]) {
		const coordinatorId = URL_OF_COORDINATOR;
		await store.createScope({ scopeId, label: scopeId, groupId: GROUP, coordinatorId });
		for (const { deviceId: id } of members)
			await store.grantScopeMembership({ scopeId, deviceId: id, effectId: `${scopeId}-${id}` });
	}
	const target = {
		remoteUrl: URL_OF_COORDINATOR,
		adminSecret: SECRET,
		device: { deviceId, ...device },
	};
	return { target, deviceId };
}

const exportOf = (deviceId: string, changes: Partial<RefusalExport> = {}): RefusalExport => ({
	version: 1,
	coordinatorId: URL_OF_COORDINATOR,
	groupId: GROUP,
	deviceId,
	exportedAt: "2026-10-01T00:00:00.000Z",
	spaces: [
		{
			scopeId: "space-1",
			refusals: [{ deviceId: "excluded", reason: "excluded", teamId: TEAM }],
		},
	],
	teams: [
		{
			teamId: TEAM,
			state: "active",
			group: "this_group",
			deviceMode: "reviewed_allowlist",
			memberIdentityIds: [],
			removedIdentityIds: [],
			choices: [],
			permanentRefusals: [],
		},
	],
	...changes,
});

it("reads the whole plan of a coordinator", async () => {
	const { target, deviceId } = await coordinator();

	const preview = await coordinatorPreviewGroupAdoptionAction(target, {
		groupId: GROUP,
		exports: [exportOf(deviceId)],
	});

	expect(preview).toMatchObject({
		groupId: GROUP,
		coordinatorId: URL_OF_COORDINATOR,
		stops: [
			{
				kind: "spaces_not_checked",
				exportedByDeviceId: deviceId,
				count: 1,
				scopeIds: ["space-2"],
			},
		],
		spaces: [
			{
				scopeId: "space-1",
				entries: [{ kind: "device", deviceId: "kept" }],
				endings: [{ deviceId: "excluded", reason: "excluded", teamIds: [TEAM] }],
				deniedForGood: [],
				waitingForReview: [],
			},
			{ scopeId: "space-2", entries: [{ deviceId: "excluded" }, { deviceId: "kept" }] },
		],
		teams: [{ teamId: TEAM, contents: null, withoutRoster: "not_bound" }],
		archivedSpaces: 0,
		digest: preview.answer.digest,
	});
	expect(preview.answer).not.toHaveProperty("request_nonce");
});

it("gives the coordinator's reason for a refusal", async () => {
	const { target, deviceId } = await coordinator();
	const exports = [exportOf(deviceId, { groupId: "another" })];
	await expect(
		coordinatorPreviewGroupAdoptionAction(target, { groupId: GROUP, exports }),
	).rejects.toMatchObject({ status: 400, code: "adoption_invalid" });
});

it("adopts the group with the digest of the preview", async () => {
	const { target, deviceId } = await coordinator();
	const spaces = ["space-1", "space-2"].map((scopeId) => ({ scopeId, refusals: [] }));
	const exports = [exportOf(deviceId, { spaces, teams: [] })];
	const request = { groupId: GROUP, exports };
	const { digest } = await coordinatorPreviewGroupAdoptionAction(target, request);

	const changed = { ...request, digest: "0".repeat(64) };
	await expect(coordinatorCommitGroupAdoptionAction(target, changed)).rejects.toMatchObject({
		code: "adoption_plan_changed",
		mayHaveApplied: false,
	});
	expect(await coordinatorCommitGroupAdoptionAction(target, { ...request, digest })).toEqual({
		commitId: expect.any(String),
	});
	await expect(coordinatorPreviewGroupAdoptionAction(target, request)).rejects.toMatchObject({
		code: "group_already_adopted",
		planDigest: digest,
	});
});

it.each([
	["another digest", { digest: "another" }],
	["another group", { group_id: "another" }],
	["no commit ID", { commit_id: undefined }],
])("doesn't take an answer with %s for an adoption", async (_what, wrong) => {
	const { target, deviceId } = await coordinator();
	vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
		const nonce = new Headers(init.headers).get("X-Opencode-Nonce");
		const right = { group_id: GROUP, digest: "d", commit_id: "commit", request_nonce: nonce };
		return Response.json({ ...right, ...wrong });
	});
	const request = { groupId: GROUP, exports: [exportOf(deviceId)], digest: "d" };
	await expect(coordinatorCommitGroupAdoptionAction(target, request)).rejects.toMatchObject({
		code: "coordinator_response_invalid",
		mayHaveApplied: true,
	});
});
