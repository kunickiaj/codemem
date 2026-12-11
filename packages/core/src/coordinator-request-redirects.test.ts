import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { lookupCoordinatorPeers, registerCoordinatorPresence } from "./coordinator-runtime.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { initTestSchema } from "./test-utils.js";

let keysDir = "";
let db: InstanceType<typeof Database>;
const config = () =>
	readCoordinatorSyncConfig({
		sync_coordinator_url: "https://coord.example.test",
		sync_coordinator_group: "team-a",
	});

beforeEach(() => {
	keysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-redirects-"));
	db = new Database(":memory:");
	initTestSchema(db);
});

afterEach(() => {
	vi.restoreAllMocks();
	db.close();
	rmSync(keysDir, { recursive: true, force: true });
});

/** The fetch options of every request whose URL contains `path`. */
function requestsTo(fetch: ReturnType<typeof vi.spyOn>, path: string): RequestInit[] {
	return fetch.mock.calls
		.filter(([url]) => String(url).includes(path))
		.map(([, init]) => init as RequestInit);
}

// An https coordinator that redirects to http must not get the signed request there,
// and its answer must not come back over http.
it("does not follow a redirect when it posts presence", async () => {
	const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));

	await registerCoordinatorPresence({ db, dbPath: ":memory:" }, config(), { keysDir });

	const sent = requestsTo(fetch, "/v1/presence");
	expect(sent.length).toBeGreaterThan(0);
	expect(sent.every((init) => init.redirect === "error")).toBe(true);
});

it("does not follow a redirect when it looks up the group's devices", async () => {
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async () => Response.json({ items: [] }));

	await lookupCoordinatorPeers({ db, dbPath: ":memory:" }, config(), { keysDir });

	const sent = requestsTo(fetch, "/v1/peers");
	expect(sent.length).toBeGreaterThan(0);
	expect(sent.every((init) => init.redirect === "error")).toBe(true);
});
