import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BetterSqliteCoordinatorStore,
	createCoordinatorApp,
	fingerprintPublicKey,
	useAdminSecretConfig,
} from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAdminSecretOptions } from "../admin-secret-options.js";
import { coordinatorCommand } from "./coordinator.js";

// As the CLI does at startup, so that --config is the config the secret is checked against.
useAdminSecretOptions(coordinatorCommand);

const URL = "https://coordinator.example.test";
const SECRET = "synthetic-admin-secret";

let dir: string;
let database: string;
let app: ReturnType<typeof createCoordinatorApp>;
let output: string;
/** What went to stdout through console.log, which holds the JSON. */
let printedJson: string;
const requests: string[] = [];

function newKey() {
	const { publicKey } = generateKeyPairSync("ed25519");
	const jwk = publicKey.export({ format: "jwk" });
	const raw = Buffer.from(jwk.x as string, "base64url");
	const prefix = Buffer.from([0, 0, 0, 11, ...Buffer.from("ssh-ed25519"), 0, 0, 0, 32]);
	const line = `ssh-ed25519 ${Buffer.concat([prefix, raw]).toString("base64")}`;
	return { publicKey: line, fingerprint: fingerprintPublicKey(line) };
}

async function withStore<T>(run: (store: BetterSqliteCoordinatorStore) => Promise<T>) {
	const store = new BetterSqliteCoordinatorStore(database);
	try {
		return await run(store);
	} finally {
		await store.close();
	}
}

/** Runs `codemem coordinator device enroll ... --remote-url`, and gives back all it printed. */
async function enroll(
	group: string,
	device: string,
	key = newKey(),
	extra: string[] = [],
	url = URL,
) {
	output = "";
	printedJson = "";
	process.exitCode = 0;
	await coordinatorCommand.parseAsync(
		[
			"device",
			"enroll",
			group,
			device,
			"--public-key",
			key.publicKey,
			"--fingerprint",
			key.fingerprint,
			"--remote-url",
			url,
			...extra,
		],
		{ from: "user" },
	);
	return output;
}

const enrolled = (group = "group-a") =>
	withStore((store) => store.listEnrolledDevices(group, true));

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-enroll-hosted-"));
	database = join(dir, "coordinator.sqlite");
	const config = join(dir, "config.json");
	writeFileSync(config, JSON.stringify({ sync_coordinator_url: URL }));
	vi.stubEnv("CODEMEM_CONFIG", config);
	vi.stubEnv("CODEMEM_DB", join(dir, "device.sqlite"));
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", undefined);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", SECRET);
	await withStore((store) => store.createGroup("group-a"));
	app = createCoordinatorApp({
		storeFactory: () => new BetterSqliteCoordinatorStore(database),
		requestVerifier: async () => false,
		runtime: { adminSecret: () => SECRET, now: () => new Date().toISOString() },
	});
	requests.length = 0;
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		requests.push(`${init.method} ${new globalThis.URL(url).pathname}`);
		return app.request(url, init);
	});
	const record = (...parts: unknown[]) => {
		output += `${parts.map(String).join(" ")}\n`;
		return true;
	};
	vi.spyOn(console, "log").mockImplementation((...parts) => {
		printedJson += parts.join(" ");
		record(...parts);
	});
	vi.spyOn(process.stdout, "write").mockImplementation(record as never);
	vi.spyOn(process.stderr, "write").mockImplementation(record as never);
});

afterEach(() => {
	useAdminSecretConfig(undefined);
	process.exitCode = 0;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

describe("coordinator device enroll --remote-url", () => {
	it("enrolls the device there and says that this shares nothing", async () => {
		const key = newKey();

		const printed = await enroll("group-a", "device-1", key);

		expect(await enrolled()).toMatchObject([
			{ device_id: "device-1", fingerprint: key.fingerprint },
		]);
		expect(printed).toContain("Enrolling alone shares nothing");
		expect(printed).not.toContain(SECRET);
		expect(process.exitCode).toBe(0);
	});

	it("says a device is already enrolled, and changes nothing", async () => {
		const key = newKey();
		await enroll("group-a", "device-1", key, ["--name", "first"]);
		requests.length = 0;

		await enroll("group-a", "device-1", key, ["--name", "second", "--json"]);

		expect(JSON.parse(printedJson)).toMatchObject({
			device_id: "device-1",
			already_enrolled: true,
		});
		expect((await enrolled())[0]?.display_name).toBe("first");
		expect(requests.filter((request) => request.startsWith("POST"))).toEqual([]);
	});

	it("keeps the key of a device that is enrolled with another one", async () => {
		const first = newKey();
		await enroll("group-a", "device-1", first);

		await enroll("group-a", "device-1", newKey(), ["--json"]);

		expect(JSON.parse(printedJson)).toMatchObject({ error: "device_enrolled_with_another_key" });
		expect((await enrolled())[0]?.fingerprint).toBe(first.fingerprint);
		expect(process.exitCode).toBe(1);
	});

	it("leaves a turned-off device off", async () => {
		const key = newKey();
		await enroll("group-a", "device-1", key);
		await withStore((store) => store.setDeviceEnabled("group-a", "device-1", false));

		const printed = await enroll("group-a", "device-1", key);

		expect(printed).toContain("turned off");
		expect((await enrolled())[0]?.enabled).toBeFalsy();
	});

	it("does not create a group that the coordinator doesn't have", async () => {
		await enroll("group-typo", "device-1", newKey(), ["--json"]);

		expect(JSON.parse(printedJson)).toMatchObject({ message: "Group not found: group-typo" });
		expect(await withStore((store) => store.getGroup("group-typo"))).toBeNull();
	});

	it("says where the admin secret is read from when there is none, and asks nothing", async () => {
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", undefined);

		const printed = await enroll("group-a", "device-1");

		expect(printed).toContain("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET");
		expect(requests).toEqual([]);
	});

	it("doesn't send the admin secret to an address other than the saved one", async () => {
		const printed = await enroll("group-a", "device-1", newKey(), [], "https://other.example.test");

		expect(printed).toContain("didn't send the coordinator admin secret");
		expect(printed).not.toContain(SECRET);
		expect(requests).toEqual([]);
	});

	it("reports an enrollment that was saved, also when the list can't be read after it", async () => {
		const forward = globalThis.fetch;
		let posted = false;
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			if (posted) return Response.json({ error: "internal_error" }, { status: 500 });
			posted = init.method === "POST";
			return forward(url, init);
		});

		const printed = await enroll("group-a", "device-1");

		expect(printed).toContain("Enrolled device-1 in group-a");
		expect(process.exitCode).toBe(0);
	});

	it("never writes to a local coordinator when the address is empty", async () => {
		await enroll("group-a", "device-1", newKey(), [], "");

		expect(process.exitCode).toBe(2);
		expect(requests).toEqual([]);
	});

	it("refuses an admin secret that a request header can't carry, without quoting it", async () => {
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", "synthetic\nsecret");

		const printed = await enroll("group-a", "device-1");

		expect(printed).toContain("line break");
		expect(printed).not.toContain("synthetic");
		expect(requests).toEqual([]);
	});

	it("keeps the local command's exit status when the fingerprint is missing", async () => {
		await coordinatorCommand.parseAsync(
			["device", "enroll", "group-a", "device-1", "--public-key", newKey().publicKey],
			{ from: "user" },
		);

		expect(process.exitCode).toBe(1);
	});

	it("reports nothing saved when the coordinator doesn't confirm the enrollment", async () => {
		const forward = globalThis.fetch;
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) =>
			init.method === "POST" ? new Response(null, { status: 204 }) : forward(url, init),
		);

		const printed = await enroll("group-a", "device-1");

		expect(printed).toContain("didn't confirm the enrollment");
		expect(process.exitCode).toBe(1);
	});

	it("takes a coordinator address with a path", async () => {
		const address = `${URL}/codemem`;
		writeFileSync(join(dir, "config.json"), JSON.stringify({ sync_coordinator_url: address }));
		const asked: string[] = [];
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			asked.push(url);
			return app.request(url.replace("/codemem", ""), init);
		});

		await enroll("group-a", "device-1", newKey(), [], address);

		expect(process.exitCode).toBe(0);
		expect(asked.every((url) => url.startsWith(`${address}/v1/admin/`))).toBe(true);
		expect(await enrolled()).toHaveLength(1);
	});

	it("refuses --db-path, which names a local coordinator database", async () => {
		await enroll("group-a", "device-1", newKey(), ["--db-path", database]);

		expect(process.exitCode).toBe(2);
		expect(requests).toEqual([]);
	});
});

describe("coordinator device enroll --config", () => {
	it("reads the address and secret from the config given with --config", async () => {
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", undefined);
		const other = join(dir, "other.json");
		writeFileSync(
			other,
			JSON.stringify({
				sync_coordinator_url: URL,
				sync_coordinator_admin_secret: SECRET,
			}),
		);

		const printed = await enroll("group-a", "device-1", newKey(), ["--config", other]);

		expect(printed).toContain("Enrolled device-1 in group-a");
		expect(printed).not.toContain(SECRET);
		expect(await enrolled()).toHaveLength(1);
	});
});
