import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coordinatorImportInviteAction } from "./coordinator-actions.js";
import { secretVariableGetsNewAddress } from "./coordinator-address-config.js";
import { coordinatorReviewInviteAction } from "./coordinator-invite-review.js";
import { encodeInvitePayload } from "./coordinator-invites.js";
import { fingerprintPublicKey } from "./sync-identity.js";

const VARIABLE = "CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET";
const ADDRESS = "https://coord.example.test";
const REFUSED = "invite_admin_secret_variable_set";

// Invitations to specific Projects are paused. The test here that uses one covers how they work
// once the pause ends.
vi.mock("./project-share-policy.js", async (load) => ({
	...(await load<typeof import("./project-share-policy.js")>()),
	EXACT_PROJECT_SHARES_PAUSED: false,
}));

const PROJECT_ANSWER = {
	status: "accepted",
	operation_id: `share_${"f".repeat(40)}`,
	trust_state: "bootstrap_grant_created",
	bootstrap_grant_id: "grant-1",
	inviter_device: {
		device_id: "inviter-device",
		public_key: "ssh-ed25519 inviter-public-key",
		fingerprint: fingerprintPublicKey("ssh-ed25519 inviter-public-key"),
	},
};

let directory: string;
let configPath: string;
const request = vi.fn();

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "admin-secret-variable-"));
	configPath = join(directory, "config.json");
	request.mockReset();
	request.mockImplementation(async () => Response.json({ ok: true, status: "enrolled" }));
	vi.stubGlobal("fetch", request);
	vi.stubEnv(VARIABLE, "test-admin-secret");
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

const invite = (kind: string, more: { operation_id?: string } = {}) =>
	encodeInvitePayload({
		v: 1,
		kind,
		coordinator_url: ADDRESS,
		group_id: "team-a",
		policy: "auto_admit",
		token: "invite-token",
		expires_at: "2099-01-01T00:00:00.000Z",
		team_name: "Team A",
		...more,
	});

const accept = (more?: { operation_id: string }) =>
	coordinatorImportInviteAction({
		inviteValue: invite("coordinator_team_invite", more),
		dbPath: join(directory, "mem.sqlite"),
		keysDir: join(directory, "keys"),
		configPath,
		confirmCoordinatorJoin: true,
		...(more ? { recipientActorId: "actor-ada", recipientDisplayName: "Ada" } : {}),
	});

const save = (config: Record<string, unknown>) => writeFileSync(configPath, JSON.stringify(config));

describe("accepting an invitation while the admin secret variable is set", () => {
	it.each([
		[{}],
		[{ sync_coordinator_url: "" }],
		[{ sync_coordinator_url: "  " }],
		[{ sync_coordinator_url: [ADDRESS] }],
		[{ sync_coordinator_url: "coord.example.test" }],
	])("is refused with the saved config %j, and nothing is sent", async (config) => {
		save(config);

		await expect(accept()).rejects.toThrow(REFUSED);

		expect(request).not.toHaveBeenCalled();
		expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(config);
	});

	it("is refused without a config, and writes none", async () => {
		await expect(accept()).rejects.toThrow(REFUSED);

		expect(request).not.toHaveBeenCalled();
		expect(existsSync(configPath)).toBe(false);
	});

	it("is refused when the address is cleared while the coordinator answers", async () => {
		save({ sync_coordinator_url: ADDRESS });
		request.mockImplementation(async () => {
			save({ sync_coordinator_url: "" });
			return Response.json({ ok: true, status: "enrolled" });
		});

		await expect(accept()).rejects.toThrow(REFUSED);

		expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({ sync_coordinator_url: "" });
	});

	it.each(["", "coord.example.test"])(
		"names the variable for a Project if the address becomes '%s'",
		async (address) => {
			save({ sync_coordinator_url: ADDRESS });
			request.mockImplementation(async () => {
				save({ sync_coordinator_url: address });
				return Response.json(PROJECT_ANSWER);
			});

			await expect(accept({ operation_id: PROJECT_ANSWER.operation_id })).rejects.toThrow(REFUSED);

			expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({
				sync_coordinator_url: address,
			});
		},
	);

	it("works when the invitation's coordinator is the saved one", async () => {
		save({ sync_coordinator_url: ADDRESS });

		await expect(accept()).resolves.toMatchObject({ status: "enrolled" });
	});

	it.each(["", "  "])("works when the variable is '%s'", async (value) => {
		vi.stubEnv(VARIABLE, value);

		await expect(accept()).resolves.toMatchObject({ status: "enrolled" });
	});
});

it.each([
	[{}],
	[{ sync_coordinator_url: [ADDRESS] }],
	[{ sync_coordinator_url: "coord.example.test" }],
])("refuses the review of an invitation too, with the saved config %j", async (config) => {
	save(config);
	const review = coordinatorReviewInviteAction({
		inviteValue: invite("team_member"),
		dbPath: join(directory, "mem.sqlite"),
		keysDir: join(directory, "keys"),
		configPath,
	});

	await expect(review).rejects.toThrow(REFUSED);
	expect(request).not.toHaveBeenCalled();
});

describe("secretVariableGetsNewAddress", () => {
	it.each([
		[{ sync_coordinator_url: ADDRESS }, "https://other.example.test", true],
		[{}, ADDRESS, true],
		[{ sync_coordinator_url: ADDRESS }, `${ADDRESS}\\`, true],
		[{ sync_coordinator_url: ADDRESS }, `${ADDRESS}/`, false],
		[{ sync_coordinator_url: ADDRESS }, "", false],
	])("answers for %j and the address '%s': %s", (config, address, expected) => {
		expect(secretVariableGetsNewAddress(config, address)).toBe(expected);
	});

	it("is false without the variable", () => {
		vi.stubEnv(VARIABLE, undefined);

		expect(secretVariableGetsNewAddress({}, ADDRESS)).toBe(false);
	});
});
