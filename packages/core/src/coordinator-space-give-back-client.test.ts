import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	coordinatorCommitSpaceGiveBackAction,
	coordinatorPreviewSpaceGiveBackAction,
} from "./coordinator-space-give-back-client.js";
import { connect } from "./db.js";
import { ensureDeviceIdentity } from "./sync-identity.js";
import { initTestSchema } from "./test-utils.js";

const space = { groupId: "group a/1", scopeId: "space-1" };
const input = {
	...space,
	revision: 1,
	deviceIds: ["a", "b"],
	digest: "digest",
	adminDevicesUpgraded: true,
};
const where = { group_id: space.groupId, scope_id: space.scopeId, digest: "digest" };
const device = {
	device_id: "a",
	identity_id: "person",
	key_fingerprint: "key",
	ownership_binding_id: "record",
	reasons: [{ team_id: "team", problem: "device_not_reviewed" }],
};
const previewed = {
	...where,
	revision: 1,
	devices: [device],
	not_returnable: [{ device_id: "c", problem: "a_newer_reason", team_ids: [] }],
	projects: [{ project_name: "garden", revision: 3 }],
	warnings: [{ code: "access_given_back", message: "text" }],
};
const committed = { ...where, device_ids: ["a", "b"], commit_id: "commit" };

let directory: string;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-give-back-client-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

function adminTarget() {
	const dbPath = join(directory, "device.sqlite");
	const keysDir = join(directory, "keys");
	const db = connect(dbPath);
	try {
		initTestSchema(db);
		const [deviceId] = ensureDeviceIdentity(db, { keysDir });
		const target = { remoteUrl: "https://coordinator.invalid", adminSecret: "secret" };
		return { ...target, device: { deviceId, dbPath, keysDir } };
	} finally {
		db.close();
	}
}

/** Answers every request with this, and records what was asked. */
function answer(body: object, status = 200) {
	const requests: { path: string; body: unknown }[] = [];
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		requests.push({ path: new URL(url).pathname, body: JSON.parse(String(init.body)) });
		const nonce = new Headers(init.headers).get("X-Opencode-Nonce");
		return Response.json({ request_nonce: nonce, ...body }, { status });
	});
	return requests;
}

const PATH = "/v1/admin/groups/group%20a%2F1/scopes/space-1/audience/give-back";

it("reads a preview, also with a reason that this device doesn't know", async () => {
	const requests = answer(previewed);
	expect(await coordinatorPreviewSpaceGiveBackAction(adminTarget(), space)).toEqual({
		...space,
		revision: 1,
		devices: [
			{
				deviceId: "a",
				identityId: "person",
				keyFingerprint: "key",
				ownershipBindingId: "record",
				reasons: [{ teamId: "team", reason: "device_not_reviewed" }],
			},
		],
		notReturnable: [{ deviceId: "c", problem: "a_newer_reason", teamIds: [] }],
		projects: [{ projectName: "garden", revision: 3 }],
		warnings: previewed.warnings,
		digest: "digest",
	});
	expect(requests).toEqual([{ path: `${PATH}/preview`, body: {} }]);
});

it("commits the devices that were confirmed", async () => {
	const requests = answer(committed);
	expect(await coordinatorCommitSpaceGiveBackAction(adminTarget(), input)).toEqual({
		commitId: "commit",
	});
	const body = {
		revision: 1,
		device_ids: ["a", "b"],
		digest: "digest",
		admin_devices_upgraded: true,
	};
	expect(requests).toEqual([{ path: PATH, body }]);
});

it.each([
	["another group", { group_id: "other" }],
	["another Space", { scope_id: "other" }],
	["another plan", { digest: "other" }],
	["other devices", { device_ids: ["a"] }],
	["another request", { request_nonce: "other" }],
	["no commit", { commit_id: undefined }],
])("says the access may be back when the answer names %s", async (_name, difference) => {
	answer({ ...committed, ...difference });
	await expect(coordinatorCommitSpaceGiveBackAction(adminTarget(), input)).rejects.toMatchObject({
		code: "coordinator_response_invalid",
		mayHaveApplied: true,
	});
});

it.each([
	["another Space", { scope_id: "other" }],
	[
		"a reason that can't be undone",
		{ devices: [{ ...device, reasons: [{ team_id: "t", problem: "device_refused" }] }] },
	],
	["no warnings", { warnings: undefined }],
])("rejects a preview with %s", async (_name, difference) => {
	answer({ ...previewed, ...difference });
	await expect(coordinatorPreviewSpaceGiveBackAction(adminTarget(), space)).rejects.toMatchObject({
		code: "coordinator_response_invalid",
	});
});

it("keeps the reason of a refusal", async () => {
	answer({ error: "device_not_returnable" }, 409);
	await expect(coordinatorCommitSpaceGiveBackAction(adminTarget(), input)).rejects.toMatchObject({
		code: "device_not_returnable",
		mayHaveApplied: false,
	});
});
