import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BetterSqliteCoordinatorStore, fingerprintPublicKey, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildCoordinatorCommand } from "./coordinator.js";

const groupId = "fixture-team";
const deviceId = "fixture-device";
const publicKey =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINdamAGCsQq31Uv+08lkBzoO4XLz2qYjJa8CGmj3B1Ea";
const exitCode = process.exitCode;
let directory: string;
let store: BetterSqliteCoordinatorStore;
let path: string;

beforeEach(async () => {
	process.exitCode = undefined;
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network forbidden")));
	directory = mkdtempSync(join(tmpdir(), "codemem-cli-enable-"));
	path = join(directory, "coordinator.sqlite");
	vi.stubEnv("CODEMEM_DB", join(directory, "device.sqlite"));
	store = new BetterSqliteCoordinatorStore(path);
	await store.createGroup(groupId);
	await store.enrollDevice(groupId, { deviceId, publicKey, fingerprint: "fixture" });
	await store.setDeviceEnabled(groupId, deviceId, false);
});

afterEach(async () => {
	try {
		expect(fetch).not.toHaveBeenCalled();
	} finally {
		await store.close();
		rmSync(directory, { recursive: true, force: true });
		process.exitCode = exitCode;
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	}
});

async function enable(id = deviceId) {
	await buildCoordinatorCommand().parseAsync(
		["device", "enable", groupId, id, "--db-path", path, "--json"],
		{ from: "user" },
	);
	return JSON.parse(String(vi.mocked(console.log).mock.lastCall?.[0]));
}

it("enables an existing disabled enrollment", async () => {
	expect(await store.getEnrollment(groupId, deviceId)).toBeNull();
	expect(await enable()).toEqual({ ok: true, group_id: groupId, device_id: deviceId });
	expect(await store.getEnrollment(groupId, deviceId)).toMatchObject({ enabled: 1 });
	expect(process.exitCode).toBeUndefined();
});

it("reports a removed device and leaves its tombstone in place", async () => {
	expect(await store.removeDevice(groupId, deviceId)).toBe(true);
	const before = await store.listDeviceRemovals();
	expect(await enable()).toMatchObject({ error: "device_removed" });
	expect(await store.getEnrollment(groupId, deviceId, true)).toBeNull();
	expect(await store.listDeviceRemovals()).toEqual(before);
	expect(process.exitCode).toBe(1);
});

it("reports a blocked device and leaves it disabled", async () => {
	const evidence = { groupId, deviceId, publicKey, fingerprint: "fixture", actorId: "operator" };
	expect(await store.createDeviceRevocation(evidence)).toMatchObject({ kind: "revoked" });
	const before = await store.listDeviceRevocations({ deviceId });
	// The store reports a blocked, still-enrolled device as `false`, like an unknown one.
	expect(await enable()).toMatchObject({ error: "device_not_enabled" });
	expect(await store.getEnrollment(groupId, deviceId, true)).toMatchObject({ enabled: 0 });
	expect(await store.listDeviceRevocations({ deviceId })).toEqual(before);
	expect(process.exitCode).toBe(1);
});

it("says that the ID or key is recorded for someone else, without suggesting a removal", async () => {
	const refusal = new Error("device_ownership_requires_verified_identity");
	vi.spyOn(BetterSqliteCoordinatorStore.prototype, "setDeviceEnabled").mockRejectedValue(refusal);
	const answer = await enable();
	expect(answer).toMatchObject({
		error: "device_ownership_requires_verified_identity",
		message: expect.stringContaining("recorded for a different device or person"),
	});
	expect(answer.message).not.toMatch(/remove|sign in/iu);
	expect(process.exitCode).toBe(1);
});

it("reports an unknown device without naming a removal", async () => {
	expect(await enable("missing")).toMatchObject({ error: "device_not_enabled" });
	expect(process.exitCode).toBe(1);
});

async function run(...args: string[]) {
	await buildCoordinatorCommand().parseAsync([...args, "--db-path", path, "--json"], {
		from: "user",
	});
	return JSON.parse(String(vi.mocked(console.log).mock.lastCall?.[0]));
}

it("does not turn a device on by enrolling it, and says how to", async () => {
	const fingerprint = fingerprintPublicKey(publicKey);
	const key = ["--public-key", publicKey, "--fingerprint", fingerprint];

	for (const id of [deviceId, "another-device"]) {
		expect(await run("device", "enroll", groupId, id, ...key)).toMatchObject({
			error: "enroll_failed",
			message: expect.stringContaining("codemem coordinator device enable"),
		});
	}

	expect(await store.listEnrolledDevices(groupId, true)).toMatchObject([
		{ device_id: deviceId, enabled: 0 },
	]);
	expect(process.exitCode).toBe(1);
});

it("does not turn a device on by approving its join request, and says how to", async () => {
	const invite = await store.createInvite({
		groupId,
		policy: "approval_required",
		expiresAt: "2099-01-01T00:00:00.000Z",
	});
	const fingerprint = fingerprintPublicKey(publicKey);
	const request = await store.createJoinRequest({
		groupId,
		deviceId,
		publicKey,
		fingerprint,
		token: String(invite.token),
	});

	// Request IDs are random base64url text, so some start with a dash. Commander reads
	// those as options unless they follow "--".
	const requestId = "-dash-leading-request";
	store.db
		.prepare("UPDATE coordinator_join_requests SET request_id = ? WHERE request_id = ?")
		.run(requestId, request.request_id);

	await buildCoordinatorCommand().parseAsync(
		["request", "approve", "--db-path", path, "--json", "--", requestId],
		{ from: "user" },
	);
	expect(JSON.parse(String(vi.mocked(console.log).mock.lastCall?.[0]))).toMatchObject({
		error: "review_failed",
		message: expect.stringContaining("Turn it on first"),
	});

	expect(await store.getEnrollment(groupId, deviceId)).toBeNull();
	expect(await store.listJoinRequests(groupId)).toMatchObject([{ status: "pending" }]);
});

it("says that it couldn't check when this device has no sharing records", async () => {
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

	expect(await enable()).toMatchObject({ ok: true });

	expect(stderr.mock.calls.join("")).toContain("no sharing records");
});

it("leaves a device off while this device refuses it a Space", async () => {
	await store.createScope({ scopeId: "space-1", label: "Engineering", groupId });
	await store.setDeviceEnabled(groupId, deviceId, true);
	await store.grantScopeMembership({ effectId: "grant", scopeId: "space-1", deviceId, groupId });
	await store.setDeviceEnabled(groupId, deviceId, false);
	const device = new MemoryStore(join(directory, "device.sqlite"));
	device.db
		.prepare(`INSERT INTO recipient_policy_deny_overlays(canonical_project_identity, scope_id,
		 device_id, generation, reason_code, created_at, updated_at)
		 VALUES ('project', 'space-1', ?, 1, 'revoked', 'then', 'then')`)
		.run(deviceId);
	device.close();

	expect(await enable()).toMatchObject({
		error: "device_refused_here",
		message: expect.stringContaining('Space "Engineering" (space-1)'),
	});
	expect(await store.getEnrollment(groupId, deviceId, true)).toMatchObject({ enabled: 0 });
});
