import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import { createCoordinatorApp } from "./coordinator-api.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { refreshConfiguredScopeMembershipCache } from "./scope-membership-cache.js";
import { MemoryStore } from "./store.js";
import { verifySignature } from "./sync-auth.js";
import { ensureDeviceIdentity, loadPublicKey } from "./sync-identity.js";

export const COORDINATOR = "https://coord.example.test";
/** Another address of the same coordinator. */
export const OTHER_ADDRESS = "https://alias.example.test";
export const GROUPS = ["team-a", "team-b"] as const;
type GroupId = (typeof GROUPS)[number];
export const spaceOf = (groupId: string) => `space-${groupId}`;

type Change = (response: Response, url: URL) => unknown;

/** A device in two groups, whose coordinator runs its real code behind `fetch`. */
export interface TwoGroups {
	store: MemoryStore;
	coordinator: BetterSqliteCoordinatorStore;
	deviceId: string;
	keysDir: string;
	dbPath: string;
	/** Every request so far, as `path` and `group_id`. */
	requests: string[];
	configure(settings: { url?: string; groups?: readonly string[]; relay?: boolean }): void;
	refresh(settings?: {
		url?: string;
		groups?: readonly string[];
		signal?: AbortSignal;
	}): ReturnType<typeof refreshConfiguredScopeMembershipCache>;
	/**
	 * Runs `change` once, after the coordinator answered the next request whose path ends so and
	 * before the device gets the answer. A returned `Response` replaces the answer.
	 */
	onNext(path: string, change: Change, options?: { host?: string }): void;
	/** Whether the device shows the memory that it received in the group's Space. */
	shows(groupId: GroupId): boolean;
	refusals(): Array<{ coordinator_id: string; group_id: string; reason: string }>;
	setEnabled(groupId: GroupId, enabled: boolean): Promise<unknown>;
	setSpaceStatus(groupId: GroupId, status: "active" | "archived"): Promise<unknown>;
	/** Gives the device another signing key, as a person does by replacing the key files. */
	replaceKey(): void;
	close(): void;
}

function receiveMemory(store: MemoryStore, groupId: string): number {
	const session = store.startSession({ cwd: "/work/api", project: "api" });
	const inserted = store.db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, confidence, tags_text,
				active, created_at, updated_at, metadata_json, rev, visibility, scope_id, import_key,
				origin_device_id, project)
			VALUES (?, 'decision', ?, 'received', 0.9, '', 1, '2026-12-01', '2026-12-01', '{}', 1, 'shared',
				?, ?, 'another-device', 'api')`)
		.run(session, `From ${groupId}`, spaceOf(groupId), `received-${groupId}`);
	return Number(inserted.lastInsertRowid);
}

async function enroll(coordinator: BetterSqliteCoordinatorStore, store: MemoryStore, dir: string) {
	const [deviceId, fingerprint] = ensureDeviceIdentity(store.db, { keysDir: dir });
	const publicKey = loadPublicKey(dir) ?? "";
	for (const groupId of GROUPS) {
		await coordinator.createGroup(groupId);
		await coordinator.enrollDevice(groupId, { deviceId, publicKey, fingerprint });
		// Its ID is its address, as in stores that name the coordinator by its URL.
		await coordinator.createScope({
			groupId,
			scopeId: spaceOf(groupId),
			label: groupId,
			coordinatorId: COORDINATOR,
			membershipEpoch: 1,
		});
		await coordinator.grantScopeMembership({
			scopeId: spaceOf(groupId),
			deviceId,
			effectId: `grant-${groupId}`,
			membershipEpoch: 1,
		});
	}
	return deviceId;
}

/** The coordinator's code closes its store after each request. Returns what really closes it. */
function keepOpen(coordinator: BetterSqliteCoordinatorStore) {
	const close = coordinator.close.bind(coordinator);
	vi.spyOn(coordinator, "close").mockResolvedValue(undefined);
	return close;
}

/** Sends every request to the coordinator's code and lets a test act before an answer arrives. */
function serve(coordinator: BetterSqliteCoordinatorStore) {
	const app = createCoordinatorApp({
		storeFactory: () => coordinator,
		runtime: { now: () => new Date().toISOString(), adminSecret: () => "fixture-admin" },
		requestVerifier: async (input) =>
			verifySignature({ ...input, bodyBytes: Buffer.from(input.bodyBytes) }),
		requestRateLimit: { limiter: { check: () => ({ allowed: true, retryAfterS: 1 }) } },
	});
	const requests: string[] = [];
	const changes: Array<{ path: string; host?: string; change: Change }> = [];
	const due = (url: URL) => {
		const index = changes.findIndex(
			({ path, host }) => url.pathname.endsWith(path) && (!host || url.origin === host),
		);
		const found = changes[index];
		if (!found) return undefined;
		changes.splice(index, 1);
		return found.change;
	};
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = new URL(String(input));
		requests.push(`${url.pathname} ${url.searchParams.get("group_id") ?? ""}`.trim());
		const change = due(url);
		const answer = await app.request(String(input), init);
		const changed = await change?.(answer.clone(), url);
		return changed instanceof Response ? changed : answer;
	});
	return { requests, changes };
}

function replaceKey(store: MemoryStore, keysDir: string, dir: string): void {
	const otherKeys = join(dir, "other-keys");
	const other = new MemoryStore(join(dir, "other.sqlite"), { keysDir: otherKeys });
	const [, fingerprint] = ensureDeviceIdentity(other.db, { keysDir: otherKeys });
	other.close();
	cpSync(otherKeys, keysDir, { recursive: true });
	store.db
		.prepare("UPDATE sync_device SET public_key = ?, fingerprint = ?")
		.run(loadPublicKey(otherKeys), fingerprint);
}

const settings = ({
	url = COORDINATOR,
	groups = GROUPS as readonly string[],
	relay = true,
} = {}) => ({
	sync_enabled: true,
	sync_coordinator_url: url,
	sync_coordinator_groups: groups,
	sync_relay_enabled: relay,
});
export async function openTwoGroups(): Promise<TwoGroups> {
	const dir = mkdtempSync(join(tmpdir(), "codemem-group-refusal-"));
	const [dbPath, keysDir, configPath] = ["mem.sqlite", "keys", "config.json"].map((name) =>
		join(dir, name),
	) as [string, string, string];
	const env = { CONFIG: configPath, KEYS_DIR: keysDir, SYNC_KEY_STORE: "file" };
	for (const [name, value] of Object.entries(env)) vi.stubEnv(`CODEMEM_${name}`, value);

	const configure: TwoGroups["configure"] = (changed) =>
		writeFileSync(configPath, JSON.stringify(settings(changed)));
	configure({});
	const seed = new MemoryStore(dbPath, { keysDir });
	const coordinator = new BetterSqliteCoordinatorStore(":memory:");
	const closeCoordinator = keepOpen(coordinator);
	const deviceId = await enroll(coordinator, seed, keysDir);
	seed.close();
	const store = new MemoryStore(dbPath, { keysDir });
	const received = new Map(GROUPS.map((groupId) => [groupId, receiveMemory(store, groupId)]));
	const { requests, changes } = serve(coordinator);
	return {
		store,
		coordinator,
		deviceId,
		keysDir,
		dbPath,
		requests,
		configure,
		refresh: ({ signal, ...changed } = {}) =>
			refreshConfiguredScopeMembershipCache(
				store.db,
				readCoordinatorSyncConfig(settings(changed)),
				{ keysDir, dbPath, signal },
			),
		onNext: (path, change, { host } = {}) => changes.push({ path, host, change }),
		shows: (groupId) => store.get(received.get(groupId) ?? 0) !== null,
		refusals: () =>
			store.db
				.prepare(
					"SELECT coordinator_id, group_id, reason FROM space_read_denials ORDER BY group_id",
				)
				.all() as ReturnType<TwoGroups["refusals"]>,
		setEnabled: (groupId, enabled) => coordinator.setDeviceEnabled(groupId, deviceId, enabled),
		setSpaceStatus: (groupId, status) =>
			coordinator.updateScope({ scopeId: spaceOf(groupId), status }),
		replaceKey: () => replaceKey(store, keysDir, dir),
		close: () => {
			store.close();
			void closeCoordinator();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}
