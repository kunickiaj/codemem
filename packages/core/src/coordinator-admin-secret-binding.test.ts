import { scryptSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coordinatorImportInviteAction, coordinatorRemoteTarget } from "./coordinator-actions.js";
import { withCoordinatorAddress } from "./coordinator-address-config.js";
import {
	ADMIN_SECRET_BINDINGS_KEY,
	allowTypedAdminSecret,
	INVITED_COORDINATOR_URL_KEY,
	recordAdminSecretAddressAtStart,
	useAdminSecretConfig,
} from "./coordinator-admin-secret-binding.js";
import { encodeInvitePayload } from "./coordinator-invites.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { mutateCodememConfigFile } from "./observer-config.js";
import { requestJson } from "./sync-http-client.js";

vi.mock("./observer-config.js", async (original) => {
	const actual = await original<typeof import("./observer-config.js")>();
	return { ...actual, mutateCodememConfigFile: vi.fn(actual.mutateCodememConfigFile) };
});

const SECRET = "test-bound-secret";
const HOME = "https://coord.example.test";
const OTHER = "https://other.example.test";

let directory: string;
let configPath: string;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "admin-secret-address-"));
	configPath = join(directory, "config.json");
	vi.stubEnv("CODEMEM_CONFIG", configPath);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", "");
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", "");
	fetchMock = vi.fn(async () => Response.json({ ok: true, status: "enrolled" }));
	vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
	useAdminSecretConfig(undefined);
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

const save = (config: Record<string, unknown>) => writeFileSync(configPath, JSON.stringify(config));
const saved = () => JSON.parse(readFileSync(configPath, "utf8"));
const serviceHasSecret = (secret = SECRET) =>
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", secret);
const setAddress = (address: string, opts?: { fromInvitation: boolean }) =>
	save(withCoordinatorAddress(saved(), address, opts).config);

const send = (address: string, secret = SECRET) =>
	requestJson("GET", `${address}/v1/admin/groups`, {
		headers: { "X-Codemem-Coordinator-Admin": secret },
	});

/** Every admin secret that reached the network, with the URL it went to. */
const sent = () =>
	fetchMock.mock.calls
		.filter(([, init]) => init?.headers?.["X-Codemem-Coordinator-Admin"] !== undefined)
		.map(([url]) => String(url));

async function acceptInvitation(coordinatorUrl: string) {
	await coordinatorImportInviteAction({
		inviteValue: encodeInvitePayload({
			v: 1,
			kind: "coordinator_team_invite",
			coordinator_url: coordinatorUrl,
			group_id: "team-a",
			policy: "auto_admit",
			token: "invite-token",
			expires_at: "2099-01-01T00:00:00.000Z",
			team_name: "Team A",
		}),
		dbPath: join(directory, "mem.sqlite"),
		keysDir: join(directory, "keys"),
		configPath,
		confirmCoordinatorJoin: true,
	});
}

it("keeps a service-only secret from the address that a terminal's invitation saved", async () => {
	// The service has the secret and no address is saved, so starting it records nothing.
	save({});
	serviceHasSecret();
	recordAdminSecretAddressAtStart();
	expect(saved()[ADMIN_SECRET_BINDINGS_KEY]).toBeUndefined();

	// A terminal without the variable accepts an invitation.
	serviceHasSecret("");
	await acceptInvitation(OTHER);
	expect(saved()[INVITED_COORDINATOR_URL_KEY]).toBe(OTHER);

	// The service starts again and tries an admin request.
	serviceHasSecret();
	recordAdminSecretAddressAtStart();
	await expect(send(OTHER)).rejects.toThrow("came from an invitation");

	expect(sent()).toEqual([]);
	expect(saved()[ADMIN_SECRET_BINDINGS_KEY]).toBeUndefined();
});

it("knows an invitation's address however it is written", async () => {
	const written = "https://COORD.example.test:443";
	save({});
	await acceptInvitation(written);
	serviceHasSecret();

	await expect(send(written)).rejects.toThrow("came from an invitation");

	expect(sent()).toEqual([]);
});

it("uses the secret once the user sets the invitation's address again", async () => {
	save({});
	await acceptInvitation(HOME);
	serviceHasSecret();

	// The same address, as `sync connect` and `config workspace` save it.
	setAddress(HOME);
	await send(HOME);

	expect(saved()[INVITED_COORDINATOR_URL_KEY]).toBeUndefined();
	expect(sent()).toEqual([`${HOME}/v1/admin/groups`]);
});

it("leaves no invitation mark when the invitation names the saved address", async () => {
	save({ sync_coordinator_url: HOME, sync_coordinator_admin_secret: SECRET });

	await acceptInvitation(HOME);
	await send(HOME);

	expect(saved()[INVITED_COORDINATOR_URL_KEY]).toBeUndefined();
	expect(sent()).toHaveLength(1);
});

describe("a secret with a record", () => {
	it("isn't sent to an address the user sets later, from the config or a request", async () => {
		save({ sync_coordinator_url: HOME });
		serviceHasSecret();
		await send(HOME);

		setAddress(OTHER);

		await expect(send(OTHER)).rejects.toThrow("belongs to another coordinator address");
		expect(sent()).toEqual([`${HOME}/v1/admin/groups`]);
	});

	it("is recorded for the old address before codemem replaces it", async () => {
		// The terminal changes the address before the secret was ever used.
		save({ sync_coordinator_url: HOME });
		serviceHasSecret();

		setAddress(OTHER);

		await expect(send(OTHER)).rejects.toThrow("belongs to another coordinator address");
		await send(HOME);
		expect(sent()).toEqual([`${HOME}/v1/admin/groups`]);
	});

	it("is recorded for the environment's address when that overrides the saved one", async () => {
		save({ sync_coordinator_url: HOME });
		serviceHasSecret();
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", OTHER);

		setAddress(OTHER);
		await send(OTHER);

		expect(sent()).toEqual([`${OTHER}/v1/admin/groups`]);
	});

	it("is recorded when a service starts, before anything changes the address", async () => {
		save({ sync_coordinator_url: HOME });
		serviceHasSecret();
		recordAdminSecretAddressAtStart();

		// Written by hand, so codemem sees no change.
		save({ ...saved(), sync_coordinator_url: OTHER });

		await expect(send(OTHER)).rejects.toThrow("belongs to another coordinator address");
		expect(sent()).toEqual([]);
	});

	it("goes to the new address after the record is removed", async () => {
		save({ sync_coordinator_url: HOME });
		serviceHasSecret();
		await send(HOME);
		setAddress(OTHER);
		const { [ADMIN_SECRET_BINDINGS_KEY]: _removed, ...rest } = saved();
		save(rest);

		await send(OTHER);

		expect(sent().at(-1)).toBe(`${OTHER}/v1/admin/groups`);
	});

	it.each([
		"https://COORD.example.test",
		"https://coord.example.test:443",
		"https://coord.example.test/",
	])("matches the address written as %s", async (written) => {
		save({ sync_coordinator_url: HOME });
		serviceHasSecret();
		await send(HOME);

		save({ ...saved(), sync_coordinator_url: written });
		await send(written.replace(/\/$/, ""));

		expect(sent()).toHaveLength(2);
	});

	it("is stored as a scrypt hash with its own salt", async () => {
		save({ sync_coordinator_url: HOME });
		serviceHasSecret();
		await send(HOME);
		serviceHasSecret("second-secret");
		await send(HOME, "second-secret");

		const records = saved()[ADMIN_SECRET_BINDINGS_KEY];

		expect(records).toHaveLength(2);
		expect(records[0].salt).not.toBe(records[1].salt);
		expect(records[0].hash).toBe(
			scryptSync(SECRET, Buffer.from(records[0].salt, "hex"), 32).toString("hex"),
		);
		expect(readFileSync(configPath, "utf8")).not.toContain(SECRET);
	});
});

it("records the saved address on first use in a config from before this change", async () => {
	save({ sync_coordinator_url: HOME, sync_coordinator_admin_secret: SECRET });

	await send(HOME);

	expect(saved()[ADMIN_SECRET_BINDINGS_KEY]).toEqual([expect.objectContaining({ url: HOME })]);
});

it("sends nothing while no address is saved, and records nothing", async () => {
	save({});
	serviceHasSecret();

	await expect(send(HOME)).rejects.toThrow("No usable coordinator address is saved");

	expect(sent()).toEqual([]);
	expect(saved()).toEqual({});
});

it("accepts the address that the environment sets", async () => {
	save({});
	serviceHasSecret();
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", HOME);

	await send(HOME);

	expect(sent()).toHaveLength(1);
});

it("refuses another destination for a saved secret that has no record yet", async () => {
	save({ sync_coordinator_url: HOME, sync_coordinator_admin_secret: SECRET });

	await expect(send(OTHER)).rejects.toThrow("isn't set up for this address");

	expect(sent()).toEqual([]);
});

it.each([
	["a record that isn't a list", { [ADMIN_SECRET_BINDINGS_KEY]: "nonsense" }],
	["an entry without an address", { [ADMIN_SECRET_BINDINGS_KEY]: [{ salt: "a", hash: "b" }] }],
])("refuses and keeps %s", async (_name, record) => {
	save({ sync_coordinator_url: HOME, ...record });
	serviceHasSecret();

	recordAdminSecretAddressAtStart();
	await expect(send(HOME)).rejects.toThrow("couldn't read which address");
	setAddress(OTHER);

	expect(sent()).toEqual([]);
	expect(saved()).toMatchObject(record);
});

const validEntry = { salt: "a".repeat(32), hash: "b".repeat(64), url: HOME };

it.each([
	["a salt that isn't hex", { salt: "z".repeat(32) }],
	["a short hash", { hash: "b".repeat(10) }],
	["an address that isn't one", { url: "ftp://coord.example.test" }],
])("doesn't record again over %s", async (_name, damage) => {
	const record = { [ADMIN_SECRET_BINDINGS_KEY]: [{ ...validEntry, ...damage }] };
	save({ sync_coordinator_url: HOME, ...record });
	serviceHasSecret();

	await expect(send(HOME)).rejects.toThrow("couldn't read which address");

	expect(sent()).toEqual([]);
	expect(saved()).toMatchObject(record);
});

it.each([`${HOME}/v1/tenant`, `${HOME}/v1/admin/tenant`])(
	"treats a coordinator mounted at %s as another one",
	async (nested) => {
		save({ sync_coordinator_url: HOME });
		serviceHasSecret();
		await send(HOME);
		setAddress(nested);

		await expect(send(nested)).rejects.toThrow("belongs to another coordinator address");

		expect(sent()).toHaveLength(1);
	},
);

it.each([`${HOME}/base?x=`, `${HOME}/base#x`])(
	"sends nothing for the address %s, where the route isn't part of the path",
	async (address) => {
		save({ sync_coordinator_url: address });
		serviceHasSecret();
		recordAdminSecretAddressAtStart();
		const recorded = saved()[ADMIN_SECRET_BINDINGS_KEY];

		await expect(send(`${address}/v1/admin/groups`)).rejects.toThrow("codemem didn't send");

		expect(sent()).toEqual([]);
		expect(saved()[ADMIN_SECRET_BINDINGS_KEY]).toEqual(recorded);
	},
);

it("never records a secret that left the config, also for the newly saved address", async () => {
	save({ sync_coordinator_admin_secret: SECRET });
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", undefined);
	coordinatorRemoteTarget();
	// `sync connect OTHER` while the command waits, aimed at OTHER with `--remote-url`.
	save(withCoordinatorAddress(saved(), OTHER).config);

	await expect(send(OTHER)).rejects.toThrow("codemem didn't send");

	expect(sent()).toEqual([]);
	expect(saved()[ADMIN_SECRET_BINDINGS_KEY]).toBeUndefined();
});

it("doesn't send when the secret leaves the config before it can be recorded", async () => {
	save({ sync_coordinator_url: HOME, sync_coordinator_admin_secret: SECRET });
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", undefined);
	coordinatorRemoteTarget();
	const actual =
		await vi.importActual<typeof import("./observer-config.js")>("./observer-config.js");
	vi.mocked(mutateCodememConfigFile).mockImplementationOnce((mutator, path, options) => {
		save({ sync_coordinator_url: HOME });
		return actual.mutateCodememConfigFile(mutator, path, options);
	});

	await expect(send(HOME)).rejects.toThrow("codemem didn't send");

	expect(sent()).toEqual([]);
	expect(saved()[ADMIN_SECRET_BINDINGS_KEY]).toBeUndefined();
});

describe("one value saved for HOME and set in the environment for OTHER", () => {
	beforeEach(() => {
		save({ sync_coordinator_url: HOME, sync_coordinator_admin_secret: SECRET });
		serviceHasSecret();
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", OTHER);
	});

	it.each([
		["a service starts", () => recordAdminSecretAddressAtStart()],
		["codemem changes the saved address", () => setAddress("https://third.example.test")],
		["its first request", () => send(HOME)],
	])("works at both addresses, and no other, after %s", async (_when, first) => {
		await first();
		fetchMock.mockClear();

		await send(HOME);
		await send(OTHER);
		await expect(send("https://third.example.test")).rejects.toThrow("codemem didn't send");

		expect(sent()).toEqual([`${HOME}/v1/admin/groups`, `${OTHER}/v1/admin/groups`]);
	});
});

it("checks a number that the config holds as the secret", async () => {
	save({ sync_coordinator_url: HOME, sync_coordinator_admin_secret: 12345 });

	await expect(send(OTHER, "12345")).rejects.toThrow("isn't set up for this address");

	expect(sent()).toEqual([]);
});

it("keeps to the record for a secret that has left the config", async () => {
	save({ sync_coordinator_url: HOME, sync_coordinator_admin_secret: SECRET });
	await send(HOME);
	const { sync_coordinator_admin_secret: _removed, ...rest } = saved();
	save(rest);

	await expect(send(OTHER)).rejects.toThrow("belongs to another coordinator address");

	expect(sent()).toHaveLength(1);
});

it.each([
	["a command", () => coordinatorRemoteTarget()],
	["the service", () => readCoordinatorSyncConfig()],
])("checks a secret that %s loaded before it left the config", async (name, load) => {
	const secret = `loaded-by-${name}`;
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", undefined);
	save({ sync_coordinator_admin_secret: secret });
	load();
	// Another process saves an address, which removes the secret before anything recorded it.
	save({ sync_coordinator_url: HOME });

	await expect(send(OTHER, secret)).rejects.toThrow("codemem didn't send");

	expect(sent()).toEqual([]);
});

it("keeps working for an address whose normal form changes twice", async () => {
	const address = `${HOME}/team/.`;
	save({ sync_coordinator_url: address });
	serviceHasSecret();

	await send(address);
	await send(address);

	expect(sent()).toHaveLength(2);
});

it("doesn't send when another process records a different address first", async () => {
	save({ sync_coordinator_url: HOME });
	serviceHasSecret();
	const actual =
		await vi.importActual<typeof import("./observer-config.js")>("./observer-config.js");
	vi.mocked(mutateCodememConfigFile).mockImplementationOnce((mutator, path, options) => {
		// The other process saved another address, used the secret there and recorded it.
		const current = saved();
		save({ sync_coordinator_url: OTHER });
		recordAdminSecretAddressAtStart();
		save({ ...current, [ADMIN_SECRET_BINDINGS_KEY]: saved()[ADMIN_SECRET_BINDINGS_KEY] });
		return actual.mutateCodememConfigFile(mutator, path, options);
	});

	await expect(send(HOME)).rejects.toThrow("belongs to another coordinator address");

	expect(sent()).toEqual([]);
});

it("keeps a secret that can't be sent out of the error", async () => {
	save({ sync_coordinator_url: HOME });
	serviceHasSecret("first-line\nsecond-line");

	const error = await send(HOME, "first-line\nsecond-line").catch((caught) => caught);

	expect(error.message).toContain("can't be sent");
	expect(error.message).not.toContain("first-line");
	expect(sent()).toEqual([]);
});

it("refuses while the config can't be parsed", async () => {
	writeFileSync(configPath, '{ "sync_coordinator_url": ');
	serviceHasSecret();
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", HOME);

	await expect(send(HOME)).rejects.toThrow("couldn't read which address");

	expect(sent()).toEqual([]);
});

it("leaves a typed secret unchecked, also when it equals a saved one", async () => {
	save({ sync_coordinator_url: HOME, sync_coordinator_admin_secret: "typed-secret" });

	await send(OTHER, "another-typed-secret");
	allowTypedAdminSecret("typed-secret");
	await send(OTHER, "typed-secret");

	expect(sent()).toHaveLength(2);
});

it("reads the address from the config file that the command was given", async () => {
	save({});
	const given = join(directory, "given.json");
	writeFileSync(
		given,
		JSON.stringify({ sync_coordinator_url: HOME, sync_coordinator_admin_secret: SECRET }),
	);
	useAdminSecretConfig(given);

	await expect(send(OTHER)).rejects.toThrow("isn't set up for this address");
	await send(HOME);

	expect(JSON.parse(readFileSync(given, "utf8"))[ADMIN_SECRET_BINDINGS_KEY]).toHaveLength(1);
});

it("never follows a redirect with the secret", async () => {
	save({ sync_coordinator_url: HOME, sync_coordinator_admin_secret: SECRET });

	await send(HOME);

	expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe("error");
});

// Saved address HOME. `variable` is CODEMEM_SYNC_COORDINATOR_URL and `record` an earlier first use.
it.each`
	secret           | variable     | request  | record   | sends
	${"saved"}       | ${undefined} | ${HOME}  | ${false} | ${true}
	${"saved"}       | ${undefined} | ${OTHER} | ${false} | ${false}
	${"saved"}       | ${HOME}      | ${HOME}  | ${false} | ${true}
	${"saved"}       | ${HOME}      | ${OTHER} | ${false} | ${false}
	${"saved"}       | ${OTHER}     | ${HOME}  | ${false} | ${true}
	${"saved"}       | ${OTHER}     | ${OTHER} | ${false} | ${false}
	${"saved"}       | ${undefined} | ${HOME}  | ${true}  | ${true}
	${"saved"}       | ${undefined} | ${OTHER} | ${true}  | ${false}
	${"saved"}       | ${HOME}      | ${HOME}  | ${true}  | ${true}
	${"saved"}       | ${HOME}      | ${OTHER} | ${true}  | ${false}
	${"saved"}       | ${OTHER}     | ${HOME}  | ${true}  | ${true}
	${"saved"}       | ${OTHER}     | ${OTHER} | ${true}  | ${false}
	${"environment"} | ${undefined} | ${HOME}  | ${false} | ${true}
	${"environment"} | ${undefined} | ${OTHER} | ${false} | ${false}
	${"environment"} | ${HOME}      | ${HOME}  | ${false} | ${true}
	${"environment"} | ${HOME}      | ${OTHER} | ${false} | ${false}
	${"environment"} | ${OTHER}     | ${HOME}  | ${false} | ${false}
	${"environment"} | ${OTHER}     | ${OTHER} | ${false} | ${true}
	${"environment"} | ${undefined} | ${HOME}  | ${true}  | ${true}
	${"environment"} | ${undefined} | ${OTHER} | ${true}  | ${false}
	${"environment"} | ${HOME}      | ${HOME}  | ${true}  | ${true}
	${"environment"} | ${HOME}      | ${OTHER} | ${true}  | ${false}
	${"environment"} | ${OTHER}     | ${HOME}  | ${true}  | ${true}
	${"environment"} | ${OTHER}     | ${OTHER} | ${true}  | ${false}
`(
	"$secret secret, variable $variable, to $request, recorded $record: sends $sends",
	async ({ secret, variable, request, record, sends }) => {
		const value = `${secret}-table-secret`;
		const stored = secret === "saved" ? { sync_coordinator_admin_secret: value } : {};
		save({ sync_coordinator_url: HOME, ...stored });
		if (secret === "environment") serviceHasSecret(value);
		else vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", undefined);
		if (record) await send(HOME, value);
		const before = saved()[ADMIN_SECRET_BINDINGS_KEY];
		fetchMock.mockClear();
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", variable);

		const outcome = await send(request, value).then(
			() => true,
			() => false,
		);

		expect(outcome).toBe(sends);
		expect(sent()).toHaveLength(sends ? 1 : 0);
		if (!sends) expect(saved()[ADMIN_SECRET_BINDINGS_KEY]).toEqual(before);
	},
);

it("lets the user confirm the variable's address for a saved secret by saving it", async () => {
	save({ sync_coordinator_url: HOME, sync_coordinator_admin_secret: SECRET });
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", undefined);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", OTHER);
	recordAdminSecretAddressAtStart();
	expect(saved()[ADMIN_SECRET_BINDINGS_KEY]).toEqual([expect.objectContaining({ url: HOME })]);
	save({ sync_coordinator_url: HOME, sync_coordinator_admin_secret: SECRET });
	await expect(send(OTHER)).rejects.toThrow("make that setting name it");

	save({ ...saved(), sync_coordinator_url: OTHER });
	await send(OTHER);

	expect(sent()).toEqual([`${OTHER}/v1/admin/groups`]);
});

it("records nothing at start for a saved secret without a saved address", () => {
	save({ sync_coordinator_admin_secret: SECRET });
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", HOME);

	recordAdminSecretAddressAtStart();

	expect(saved()[ADMIN_SECRET_BINDINGS_KEY]).toBeUndefined();
});
