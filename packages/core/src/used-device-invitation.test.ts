/** A device that already has memories keeps its person when it gets a Team or add-device invitation. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coordinatorImportInviteAction } from "./coordinator-actions.js";
import { coordinatorReviewInviteAction } from "./coordinator-invite-review.js";
import { encodeInvitePayload } from "./coordinator-invites.js";
import type { Database } from "./db.js";
import { connect } from "./db.js";
import { initDatabase } from "./maintenance.js";
import { readCodememConfigFileAtPath } from "./observer-config.js";
import {
	type RecipientReviewedIntentV1,
	recipientReviewedIntentDigest,
} from "./recipient-reviewed-intent.js";
import { MemoryStore } from "./store.js";
import { ensureDeviceIdentity } from "./sync-identity.js";

const JOURNEYS = ["add_device", "team_member"] as const;
type Journey = (typeof JOURNEYS)[number];

const INVITED = "identity-target";
/** The person that the invitation names. */
let target = INVITED;
const NOW = "2027-01-01T00:00:00.000Z";
const URL = "https://coordinator.example.test";

let directory: string;
let dbPath: string;
let keysDir: string;
let configPath: string;
let requests: string[];
/** Runs while the coordinator answers the join. */
let whileJoining: () => void;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-used-device-"));
	dbPath = join(directory, "mem.sqlite");
	keysDir = join(directory, "keys");
	configPath = join(directory, "config.json");
	writeFileSync(configPath, "{}");
	vi.stubEnv("CODEMEM_CONFIG", configPath);
	vi.stubEnv("CODEMEM_KEYS_DIR", keysDir);
	target = INVITED;
	requests = [];
	whileJoining = () => undefined;
	initDatabase(dbPath);
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

function withDb<T>(use: (db: Database) => T): T {
	const db = connect(dbPath);
	try {
		return use(db);
	} finally {
		db.close();
	}
}

const giveDeviceAnId = () => withDb((db) => ensureDeviceIdentity(db, { keysDir })[0]);

/** Records a memory as capture does, and returns its ID. */
function record(): number {
	const store = new MemoryStore(dbPath);
	try {
		const session = store.db
			.prepare("INSERT INTO sessions(started_at, project) VALUES (?, 'notes')")
			.run(NOW).lastInsertRowid;
		return store.remember(Number(session), "discovery", "A title", "A text", 0.9);
	} finally {
		store.close();
	}
}

/** Records a memory and then stores it under the given person and origin. */
function recordAs(actorId: string | null, origin: string | null): void {
	const id = record();
	withDb((db) =>
		db
			.prepare("UPDATE memory_items SET actor_id = ?, origin_device_id = ? WHERE id = ?")
			.run(actorId, origin, id),
	);
}

const sessionsBecome = (sql: string) => withDb((db) => db.exec(`UPDATE sessions SET ${sql}`));
const forgetAll = () =>
	withDb((db) => db.prepare("UPDATE memory_items SET active = 0, deleted_at = ?").run(NOW));

function intentFor(journey: Journey): RecipientReviewedIntentV1 {
	const base = { version: 1 as const, projects: [], excludedProjects: [] };
	if (journey === "add_device")
		return {
			...base,
			journey,
			targetIdentity: { identityId: target, displayName: "Target Person" },
		};
	return {
		...base,
		journey: "team",
		team: { teamId: "team-a", displayName: "Team A", futureProjectsInherit: true },
	};
}

/** An invitation, and a coordinator that lets this device review and accept it. */
async function invited(journey: Journey) {
	const intent = intentFor(journey);
	const digest = await recipientReviewedIntentDigest(intent);
	const named =
		journey === "add_device"
			? { target_identity_id: target }
			: { policy_team_id: "team-a", assigned_identity_id: target };
	vi.stubGlobal("fetch", async (url: string) => {
		requests.push(new globalThis.URL(url).pathname);
		if (url.endsWith("/v1/join")) whileJoining();
		return Response.json({
			...{ ok: true, status: "accepted", kind: journey, group_id: "group-a" },
			...{ identity_id: target, reviewed_preview_digest: digest, reviewed_intent: intent },
			...named,
		});
	});
	const profile = {
		...{ dbPath, keysDir, configPath },
		...{ recipientDisplayName: "Target Person", deviceDisplayName: "Laptop" },
		inviteValue: encodeInvitePayload({
			...{ v: 1, kind: journey, coordinator_url: URL, group_id: "group-a", policy: "auto_admit" },
			...{ token: "a-token", expires_at: "2099-01-01T00:00:00.000Z", team_name: null },
			...{ reviewed_preview_digest: digest },
			...named,
		}),
	};
	const review = () => coordinatorReviewInviteAction(profile);
	const accept = (reviewedOnboardingDigest: string) =>
		coordinatorImportInviteAction({
			...profile,
			reviewedOnboardingDigest,
			confirmCoordinatorJoin: true,
		});
	return { review, accept };
}

/** Everything that says whose device this is and whether it syncs. */
const ownership = () => ({
	config: readCodememConfigFileAtPath(configPath),
	...withDb((db) => ({
		people: db.prepare("SELECT actor_id, is_local, status FROM actors ORDER BY actor_id").all(),
		devices: db.prepare("SELECT device_id, identity_id FROM identity_devices").all(),
		teams: db.prepare("SELECT team_id FROM policy_teams").all(),
		peers: db.prepare("SELECT peer_device_id FROM sync_peers").all(),
		memories: db.prepare("SELECT id, actor_id, origin_device_id FROM memory_items").all(),
	})),
});

const OWN_MEMORIES: Record<string, () => void> = {
	"recorded before the device had an ID": () => {
		record();
		giveDeviceAnId();
	},
	"recorded under the device's first person": () => {
		giveDeviceAnId();
		record();
	},
	"without a person or an origin": () => {
		giveDeviceAnId();
		recordAs(null, null);
	},
	"without a person, from this device": () => recordAs(" ", giveDeviceAnId()),
	"of another person, from this device": () => recordAs("identity-other", giveDeviceAnId()),
	"of another person, without an origin": () => {
		giveDeviceAnId();
		recordAs("identity-other", "local");
	},
	"imported without an origin": () => {
		giveDeviceAnId();
		recordAs("identity-other", "local");
		sessionsBecome("import_key = 'export|session|1'");
	},
};
const everyCase = <T extends string>(kinds: T[]) =>
	JOURNEYS.flatMap((journey) => kinds.map((kind) => [journey, kind] as const));

describe("an invitation on a device with its own memories", () => {
	it.each(everyCase(Object.keys(OWN_MEMORIES)))(
		"is refused for %s with a memory %s, and changes nothing",
		async (journey, kind) => {
			OWN_MEMORIES[kind]?.();
			const { review, accept } = await invited(journey);
			const before = ownership();

			await expect(review()).rejects.toThrow("invite_identity_conflict");
			await expect(accept("any-digest")).rejects.toThrow("invite_identity_conflict");

			expect(ownership()).toEqual(before);
			expect(requests).toEqual([]);
		},
	);

	it.each(everyCase(Object.keys(OWN_MEMORIES)))(
		"is refused for %s with a forgotten memory %s",
		async (journey, kind) => {
			OWN_MEMORIES[kind]?.();
			forgetAll();
			const { review } = await invited(journey);

			await expect(review()).rejects.toThrow("invite_identity_conflict");
		},
	);

	it.each(JOURNEYS)(
		"is refused for %s when it names the person used before the ID",
		async (journey) => {
			record();
			giveDeviceAnId();
			target = "local:local";
			const { review } = await invited(journey);

			await expect(review()).rejects.toThrow("invite_identity_conflict");
		},
	);

	it.each(JOURNEYS)("is refused for %s when one is recorded during the join", async (journey) => {
		giveDeviceAnId();
		const { review, accept } = await invited(journey);
		const { reviewed_onboarding_digest: digest } = await review();
		whileJoining = () => recordAs(null, null);
		const before = ownership();

		await expect(accept(digest)).rejects.toThrow("invite_identity_conflict");

		expect({ ...ownership(), memories: [] }).toEqual(before);
		expect(requests).toContain("/v1/join");
	});
});

describe("an invitation on a device with memories from other devices only", () => {
	const RECEIVED: Record<string, () => void> = {
		"with a person": () => recordAs("identity-other", "other-device"),
		"without a person": () => recordAs(null, "other-device"),
		"from before that device had an ID": () => {
			recordAs("local:local", "local");
			sessionsBecome("user = 'sync', tool_version = 'sync_replication'");
		},
	};

	it.each(everyCase(Object.keys(RECEIVED)))(
		"is accepted for %s with a memory %s",
		async (journey, kind) => {
			giveDeviceAnId();
			RECEIVED[kind]?.();
			const { review, accept } = await invited(journey);

			await accept((await review()).reviewed_onboarding_digest);

			expect(ownership()).toMatchObject({
				config: { actor_id: target, sync_enabled: true },
				people: [{ actor_id: target, is_local: 1, status: "active" }],
			});
		},
	);
});

describe("an invitation that was interrupted", () => {
	const finished = { status: "accepted", identity_id: INVITED };

	it.each(JOURNEYS)("finishes for %s after only the config was saved", async (journey) => {
		const deviceId = giveDeviceAnId();
		const { review, accept } = await invited(journey);
		const { reviewed_onboarding_digest: digest } = await review();
		writeFileSync(configPath, JSON.stringify({ actor_id: target, sync_enabled: true }));
		const store = new MemoryStore(dbPath);
		expect([store.actorId, store.deviceId]).toEqual([target, deviceId]);
		store.close();
		record();

		await expect(accept(digest)).resolves.toMatchObject(finished);
	});

	it.each(JOURNEYS)("can be accepted again for %s after it finished", async (journey) => {
		const deviceId = giveDeviceAnId();
		withDb((db) =>
			db
				.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
					VALUES (?, 'First', 1, 'active', ?, ?)`)
				.run(`local:${deviceId}`, NOW, NOW),
		);
		const { review, accept } = await invited(journey);
		const { reviewed_onboarding_digest: digest } = await review();
		await accept(digest);
		record();

		await expect(accept(digest)).resolves.toMatchObject(finished);
	});

	it("lets a device that already has the invited person join their Team with old memories", async () => {
		giveDeviceAnId();
		const first = await invited("add_device");
		await first.accept((await first.review()).reviewed_onboarding_digest);
		recordAs(null, null);
		const team = await invited("team_member");

		await expect(
			team.accept((await team.review()).reviewed_onboarding_digest),
		).resolves.toMatchObject(finished);
	});
});
