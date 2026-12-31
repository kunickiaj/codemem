import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	LEGACY_SOURCE_HISTORY_SCHEMA_SQL,
	pinLegacySourceTransport,
} from "./legacy-source-history-store.js";
import { loadSpaceHolds, snapshotArrivalWaits } from "./space-content-hold.js";
import { readWaitingSpaces, waitingSpacesLines } from "./space-hold-report.js";
import { initTestSchema } from "./test-utils.js";

const CONFIGURED = {
	sync_coordinator_url: "https://coordinator.example.test",
	sync_coordinator_group: "group-1",
};
const MANAGERS = ["coordinator", "future", "local", "manual", "invite"];

let directory: string;
let config: string;
let db: InstanceType<typeof Database>;

const settings = (value: unknown) => writeFileSync(config, JSON.stringify(value));
const holds = () =>
	Object.fromEntries(MANAGERS.map((manager) => [manager, loadSpaceHolds(db)(`space-${manager}`)]));
const COORDINATOR_ONLY = { future: "unknown_manager", local: null, manual: null, invite: null };

function joinSpace(scopeId: string, manager: string, status = "active") {
	const now = "2026-01-01T00:00:00Z";
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, membership_epoch,
		status, created_at, updated_at) VALUES (?, ?, 'team', ?, 1, 'active', ?, ?)`).run(
		scopeId,
		scopeId,
		manager,
		now,
		now,
	);
	db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
		updated_at) VALUES (?, 'this-device', 'member', ?, 1, ?)`).run(scopeId, status, now);
}

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-space-hold-"));
	config = join(directory, "config.json");
	vi.stubEnv("CODEMEM_CONFIG", config);
	db = new Database(":memory:");
	initTestSchema(db);
	const now = "2026-01-01T00:00:00Z";
	db.prepare(
		"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES ('this-device', 'key', 'pin', ?)",
	).run(now);
	db.prepare("INSERT INTO sync_peers(peer_device_id, created_at) VALUES ('peer', ?)").run(now);
	for (const manager of MANAGERS) joinSpace(`space-${manager}`, manager);
});
afterEach(() => {
	vi.unstubAllEnvs();
	db.close();
	rmSync(directory, { recursive: true, force: true });
});

describe("the coordinator settings", () => {
	it("hold nothing in a coordinator's Space while they name one", () => {
		settings(CONFIGURED);
		expect(holds()).toEqual({ coordinator: null, ...COORDINATOR_ONLY });
	});

	it.each([
		["a config without one", () => settings({ sync_enabled: true }), "no_coordinator"],
		["no config file", () => {}, "no_coordinator"],
		["an empty config file", () => writeFileSync(config, ""), "no_coordinator"],
		[
			"only a URL",
			() => settings({ sync_coordinator_url: CONFIGURED.sync_coordinator_url }),
			"coordinator_incomplete",
		],
		[
			"only a group",
			() => settings({ sync_coordinator_group: "group-1" }),
			"coordinator_incomplete",
		],
		[
			"a URL that is refused",
			() => settings({ ...CONFIGURED, sync_coordinator_url: "http://192.0.2.1" }),
			"coordinator_incomplete",
		],
		[
			"only a URL that is refused",
			() => settings({ sync_coordinator_url: "http://192.0.2.1" }),
			"coordinator_incomplete",
		],
		[
			"a file where its folder should be",
			() => {
				const file = join(directory, "file");
				writeFileSync(file, "");
				vi.stubEnv("CODEMEM_CONFIG", join(file, "config.json"));
			},
			"settings_unreadable",
		],
		["a file cut off halfway", () => writeFileSync(config, '{ "sync_coord'), "settings_unreadable"],
		["a file that holds a list", () => writeFileSync(config, "[]"), "settings_unreadable"],
		["a folder in its place", () => mkdirSync(config), "settings_unreadable"],
		[
			"a file this user can't read",
			() => {
				settings(CONFIGURED);
				chmodSync(config, 0);
			},
			"settings_unreadable",
		],
	])("hold a coordinator's Space, and no other known one: %s", (_name, write, hold) => {
		write();
		expect(holds()).toEqual({ coordinator: hold, ...COORDINATOR_ONLY });
	});

	it("count from the environment, unless the file can't be read", () => {
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", CONFIGURED.sync_coordinator_url);
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUP", CONFIGURED.sync_coordinator_group);
		expect(holds()).toEqual({ coordinator: null, ...COORDINATOR_ONLY });

		// The file may exclude Projects from sync, and nobody can tell which.
		writeFileSync(config, "{");
		expect(holds()).toEqual({ coordinator: "settings_unreadable", ...COORDINATOR_ONLY });
	});
});

it("holds nothing in Local only or in a Space it has no record of", () => {
	db.prepare(
		"INSERT OR REPLACE INTO replication_scopes(scope_id, label, kind, authority_type, membership_epoch, status, created_at, updated_at) VALUES ('local-default', 'Local', 'user', 'coordinator', 1, 'active', '', '')",
	).run();
	const hold = loadSpaceHolds(db);
	for (const scopeId of ["local-default", "unheard-of", "", null, undefined])
		expect(hold(scopeId), String(scopeId)).toBeNull();
});

it("holds a pinned Space whoever manages it, until the pin is gone", () => {
	settings(CONFIGURED);
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	pinLegacySourceTransport(db, "coordinator", "group-1", new Set(["space-coordinator"]));
	expect(loadSpaceHolds(db)("space-coordinator")).toBe("unfinished_move");

	db.prepare("DELETE FROM legacy_source_transport_sources").run();
	expect(loadSpaceHolds(db)("space-coordinator")).toBeNull();
});

it("applies snapshots without a coordinator, but not when it can't tell", () => {
	const waits = () => MANAGERS.filter((manager) => snapshotArrivalWaits(db, `space-${manager}`));
	settings(CONFIGURED);
	expect(waits()).toEqual(["future"]);
	settings({});
	expect(waits()).toEqual(["future"]);
	writeFileSync(config, "{");
	expect(waits()).toEqual(["coordinator", "future"]);
});

describe("what doctor and Devices say", () => {
	it("counts the waiting Spaces this device is an active member of, by reason", () => {
		settings({});
		joinSpace("space-second", "coordinator");
		joinSpace("space-left", "coordinator", "revoked");
		expect(readWaitingSpaces(db)).toEqual([
			{ reason: "no_coordinator", spaces: 2 },
			{ reason: "unknown_manager", spaces: 1 },
		]);

		db.prepare("DELETE FROM sync_peers").run();
		expect(readWaitingSpaces(db)).toEqual([]);
	});

	it("gives the reason, that deletions may wait too, and the next step", () => {
		const [line] = waitingSpacesLines([{ reason: "unknown_manager", spaces: 1 }], "viewer");
		expect(line).toBe(
			"New memories and changes in 1 Space are waiting to sync because this version of codemem doesn't support how sharing is managed there. Some deletions may be waiting too. Update codemem on this device.",
		);
	});

	it("names the environment only where a command can lack the service's", () => {
		const waiting = [{ reason: "no_coordinator", spaces: 2 } as const];
		expect(waitingSpacesLines(waiting, "command")[0]).toContain("CODEMEM_SYNC_COORDINATOR_URL");
		expect(waitingSpacesLines(waiting, "viewer")[0]).not.toContain("CODEMEM_");
	});
});
