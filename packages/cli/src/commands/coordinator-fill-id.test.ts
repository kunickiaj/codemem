import * as p from "@clack/prompts";
import { BetterSqliteCoordinatorStore, createCoordinatorApp } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildCoordinatorCommand } from "./coordinator.js";

const ORIGIN = "https://coordinator.example.test";
const SECRET = "fixture-admin";
const url = vi.hoisted(() => ({ current: "" }));
const configured = vi.hoisted(() => ({ secret: "" }));
vi.mock("@codemem/core", async (original) => ({
	...(await original<typeof import("@codemem/core")>()),
	readCodememConfigFile: () => ({
		sync_coordinator_url: url.current,
		sync_coordinator_admin_secret: configured.secret,
	}),
}));
vi.mock("@clack/prompts", { spy: true });

const ROWS = { scope: {}, members: [] };
const initialExitCode = process.exitCode;
let store: BetterSqliteCoordinatorStore;

beforeEach(async () => {
	process.exitCode = undefined;
	url.current = ORIGIN;
	configured.secret = SECRET;
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", undefined);
	// The mocked config isn't on disk, so the environment names the address too.
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", ORIGIN);
	store = new BetterSqliteCoordinatorStore(":memory:");
	vi.spyOn(store, "close").mockResolvedValue();
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(p.log, "error").mockImplementation(() => {});
	serveWith({ spaceCoordinatorId: ORIGIN });
	await store.createGroup("team");
	await store.createScope({ scopeId: "work", label: "Work", groupId: "team" });
	await store.enrollDevice("team", { deviceId: "laptop", publicKey: "k", fingerprint: "f" });
	await store.grantScopeMembership({ scopeId: "work", deviceId: "laptop", effectId: "grant" });
});
afterEach(() => {
	process.exitCode = initialExitCode;
	store.db.close();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

function serveWith(options: { spaceCoordinatorId?: string }) {
	const app = createCoordinatorApp({
		storeFactory: () => store,
		runtime: { adminSecret: () => SECRET, now: () => new Date().toISOString() },
		requestVerifier: () => false,
		...options,
	});
	vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
		Promise.resolve(app.request(url, init)),
	);
}

const run = (...args: string[]) =>
	buildCoordinatorCommand().parseAsync(["domain", "fill-coordinator-id", "team", "work", ...args], {
		from: "user",
	});
const printed = () =>
	vi
		.mocked(console.log)
		.mock.calls.map(([line]) => String(line))
		.join("\n");
const answer = () => JSON.parse(String(vi.mocked(console.log).mock.lastCall?.[0]));
const ids = () =>
	["coordinator_scopes", "coordinator_scope_memberships"].map((table) =>
		store.db.prepare(`SELECT coordinator_id FROM ${table}`).pluck().get(),
	);

it("previews, writes the preview it is given, and undoes it", async () => {
	for (const [undo, before, after] of [
		[[], null, ORIGIN],
		[["--undo"], ORIGIN, null],
	] as const) {
		await run(...undo, "--json");
		expect(answer()).toMatchObject({
			applied: false,
			before: { scope: { coordinator_id: before }, members: [{ device_id: "laptop" }] },
			after: { scope: { coordinator_id: after } },
			current_devices: ["laptop"],
		});
		expect(ids()).toEqual([before, before]);
		await run(...undo, "--digest", answer().digest, "--json");
		expect(answer()).toMatchObject({ applied: true, after: { scope: { coordinator_id: after } } });
		expect(ids()).toEqual([after, after]);
	}
	expect(process.exitCode).toBeUndefined();
});

it.each([
	[true, [ORIGIN, ORIGIN]],
	[false, [null, null]],
])("asks in a terminal, and writes only after a yes (%s)", async (yes, expected) => {
	const terminals = [process.stdin, process.stdout];
	const before = terminals.map((stream) => stream.isTTY);
	for (const stream of terminals) stream.isTTY = true;
	vi.mocked(p.confirm).mockResolvedValue(yes);
	try {
		await run();
	} finally {
		terminals.forEach((stream, index) => {
			stream.isTTY = before[index] as boolean;
		});
	}
	expect(printed()).toContain(`Coordinator ID: none -> ${ORIGIN}`);
	expect(printed()).toContain("laptop: member, active, epoch 0");
	expect(ids()).toEqual(expected);
});

it("names what stops it, and exits with an error", async () => {
	await store.createScope({ scopeId: "home", label: "Home", groupId: "team", coordinatorId: "x" });
	await run("--json");
	expect(answer()).toEqual({
		error: "group_coordinator_id_differs",
		message: "Other Sharing domains of the group have a different ID: home. Nothing was changed.",
	});
	expect(process.exitCode).toBe(1);

	serveWith({});
	await run("--json");
	expect(answer().error).toBe("coordinator_id_not_configured");
	vi.stubGlobal("fetch", () => Promise.resolve(new Response("404 Not Found", { status: 404 })));
	await run("--json");
	expect(answer().message).toContain("Update the coordinator.");
	expect(ids()).toEqual([null, null]);
});

it.each([
	["http://localhost:7347", 1, undefined],
	["https://coordinator.example.test/base/", 1, undefined],
	["http://coordinator.example.test", 0, "coordinator_url_https_required"],
	["", 0, "configuration_unavailable"],
])("with the coordinator URL '%s', sends %i requests", async (configured, requests, error) => {
	url.current = configured;
	const fetched = vi.fn(async (_url: string) =>
		Response.json({ before: ROWS, after: ROWS, current_devices: [], digest: "d" }),
	);
	vi.stubGlobal("fetch", fetched);
	await run("--json");
	expect(fetched).toHaveBeenCalledTimes(requests);
	if (requests) expect(fetched.mock.lastCall?.[0]).toMatch(/[^/]\/v1\/admin\/groups\/team\//u);
	expect(answer().error).toBe(error);
});

it.each(["", "stale-secret"])(
	"takes the admin secret from the environment before the config's '%s'",
	async (inConfig) => {
		configured.secret = inConfig;
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", SECRET);
		await run("--json");
		expect(answer()).toMatchObject({
			applied: false,
			after: { scope: { coordinator_id: ORIGIN } },
		});
	},
);

it("doesn't claim that nothing changed when the answer to a write is lost", async () => {
	vi.stubGlobal("fetch", () => Promise.reject(new Error("connection lost")));
	await run("--digest", "d", "--json");
	expect(answer()).toMatchObject({
		error: "coordinator_id_change_unavailable",
		message: expect.stringContaining("Couldn't confirm whether the ID was changed."),
	});
});
