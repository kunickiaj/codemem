import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	BetterSqliteCoordinatorStore,
	connect,
	createCoordinatorApp,
	decodeInvitePayload,
	ensureDeviceIdentity,
	executeShareProvisioning,
	fingerprintPublicKey,
	initDatabase,
	MemoryStore,
	PROJECT_SHARES_PAUSED_REFUSAL,
	ProjectSharesPausedError,
	projectShareLifecycle,
	type ShareProvisioningDependencies,
} from "../../packages/core/src/index.ts";
import {
	coordinatorRecords,
	type EarlierShareInput,
	shareRecords,
	storeEarlierInvitation,
	storeEarlierShare,
	storeReceivedShare,
} from "../scripts/earlier-project-share.ts";
import {
	assertNewInvitationRefused,
	assertUnfinishedInvitationRefused,
	assertUnfinishedSharePaused,
	type UnfinishedInvitation,
} from "./project-share-pause.js";
import type { ScenarioContext } from "./scenario-context.js";

const COORDINATOR = "http://coordinator:7347";
const PROJECT = "https://example.invalid/acme/api.git";
const RECIPIENT = {
	deviceId: "mate-device",
	deviceName: "Mate Mac",
	publicKey: "mate-public-key",
	fingerprint: fingerprintPublicKey("mate-public-key"),
};
const share: EarlierShareInput = {
	state: "waiting_for_acceptance",
	groupId: "team",
	teammateName: "Mate",
	projects: [{ canonicalIdentity: PROJECT, displayName: "api" }],
};
const REFUSAL = { status: 409, body: PROJECT_SHARES_PAUSED_REFUSAL };

let directory: string;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-e2e-pause-"));
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "missing-config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", join(directory, "keys"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

function readCoordinator(path: string) {
	const db = connect(path);
	try {
		return coordinatorRecords(db);
	} finally {
		db.close();
	}
}

/** Every request a device can send the coordinator about one invitation. */
function coordinatorRequests(operationId: string, token: string): Array<[string, RequestInit]> {
	const post = (body: object): RequestInit => ({
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	return [
		["/v1/invites/inspect", post({ token })],
		[
			"/v1/join",
			post({
				token,
				operation_id: operationId,
				device_id: RECIPIENT.deviceId,
				public_key: RECIPIENT.publicKey,
				fingerprint: RECIPIENT.fingerprint,
			}),
		],
		[
			`/v1/admin/project-invites/${operationId}?group_id=team`,
			{ headers: { "X-Codemem-Coordinator-Admin": "admin" } },
		],
	];
}

describe("shares seeded as an earlier version left them", () => {
	let owner: MemoryStore;

	beforeEach(() => {
		const path = join(directory, "owner.sqlite");
		initDatabase(path);
		owner = new MemoryStore(path);
		const keysDir = join(directory, "keys");
		owner.adoptEnsuredDeviceIdentity(ensureDeviceIdentity(owner.db, { keysDir })[0]);
		owner.db.exec(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			VALUES ('identity:mate', 'Mate', 0, 'active', '2026-01-01', '2026-01-01');
			INSERT INTO identity_devices(device_id, identity_id, display_name, status, provenance,
				revision, migration_state, idempotency_key, created_at, updated_at)
			VALUES ('mate-device', 'identity:mate', 'Mate Mac', 'active', 'test', '1', 'native',
				'mate-device', '2026-01-01', '2026-01-01')`);
	});
	afterEach(() => owner.close());

	const lifecycle = (state: string) =>
		projectShareLifecycle({
			state,
			personName: "Mate",
			deviceName: "Mate Mac",
			deviceLastSeenAt: null,
			steps: [],
			now: "2026-12-24T00:00:00.000Z",
		});

	it("stay unfinished when the shipped source is asked to finish them", async () => {
		const seeded = storeEarlierShare(owner, {
			...share,
			state: "provisioning",
			recipient: RECIPIENT,
		});
		const before = shareRecords(owner.db);

		await expect(
			executeShareProvisioning(
				owner.db,
				{ operationId: seeded.operationId, initiatingDeviceId: owner.deviceId },
				{} as ShareProvisioningDependencies,
			),
		).rejects.toBeInstanceOf(ProjectSharesPausedError);

		expect(shareRecords(owner.db)).toEqual(before);
		expect(before.recipients).toEqual([
			expect.objectContaining({
				recipient_id: "identity:mate",
				provenance: "exact_project_invite",
			}),
		]);
		expect(lifecycle(String(before.shares[0]?.state))).toMatchObject({
			lifecycle: "paused",
			primaryAction: null,
		});
	});

	it("differ only in their progress once finished", () => {
		const unfinished = storeEarlierShare(owner, {
			...share,
			state: "provisioning",
			recipient: RECIPIENT,
		});
		const before = shareRecords(owner.db);
		const finished = storeEarlierShare(owner, { ...share, state: "active", recipient: RECIPIENT });
		const after = shareRecords(owner.db);

		expect(finished).toEqual(unfinished);
		expect(after.shares).toEqual([{ ...before.shares[0], state: "active" }]);
		expect(before.steps.some((step) => step.status === "pending")).toBe(true);
		expect(after.steps.every((step) => step.status === "completed")).toBe(true);
		expect({ ...after, shares: [], steps: [] }).toEqual({ ...before, shares: [], steps: [] });
		expect(lifecycle("active").lifecycle).toBe("active");
	});

	it("give the teammate's device the owner and the shared Projects", () => {
		const seeded = storeEarlierShare(owner, { ...share, state: "active", recipient: RECIPIENT });
		const path = join(directory, "mate.sqlite");
		initDatabase(path);
		const mate = connect(path);
		try {
			storeReceivedShare(mate, {
				share: seeded,
				deviceId: "mate-device",
				coordinatorUrl: COORDINATOR,
			});

			const records = shareRecords(mate);
			expect(records.devices).toEqual([{ peer_device_id: owner.deviceId, actor_id: null }]);
			expect(records.received).toEqual([
				{
					source_operation_id: seeded.operationId,
					canonical_project_identity: PROJECT,
					status: "active",
				},
			]);
		} finally {
			mate.close();
		}
	});

	it("can't be reviewed, accepted or read back at the shipped coordinator", async () => {
		const path = join(directory, "coordinator.sqlite");
		const store = new BetterSqliteCoordinatorStore(path);
		await store.createGroup("team", "Team");
		await store.close();
		const seeded = storeEarlierShare(owner, share);
		const { encoded, token } = await storeEarlierInvitation(path, {
			share: seeded,
			coordinatorUrl: COORDINATOR,
			inviterName: "Owner",
		});
		expect(decodeInvitePayload(encoded)).toMatchObject({ token, operation_id: seeded.operationId });
		const before = readCoordinator(path);
		expect(before.invitations).toEqual([
			{
				operation_id: seeded.operationId,
				invite_kind: "project_share",
				consumed_at: null,
				revoked_at: null,
			},
		]);
		const app = createCoordinatorApp({
			storeFactory: () => new BetterSqliteCoordinatorStore(path),
			runtime: { adminSecret: () => "admin", now: () => "2026-12-24T00:00:00.000Z" },
			requestVerifier: async () => true,
		});

		for (const [url, init] of coordinatorRequests(seeded.operationId, token)) {
			const response = await app.request(url, init);
			expect([url, response.status, await response.json()]).toEqual([
				url,
				REFUSAL.status,
				REFUSAL.body,
			]);
		}
		expect(readCoordinator(path)).toEqual(before);
	});
});

describe("the scenario checks", () => {
	const invitation: UnfinishedInvitation = {
		encoded: "encoded-invitation",
		token: "invitation-token",
		share: {
			operationId: "share_earlier",
			reviewedProjectSetDigest: "digest",
			inviter: {
				actorId: "owner",
				deviceId: "owner-device",
				publicKey: "key",
				fingerprint: "print",
			},
			personId: "mate",
			groupId: "team",
			projects: share.projects,
		},
	};
	const recipientIdentity = { device_id: "mate-device", public_key: "key", fingerprint: "print" };
	const PAUSED = { status: 200, body: { lifecycle: { state: "paused", primary_action: null } } };

	/** Stands in for the containers. `answer` replaces the refusal of one request. */
	function containers(answer: (url: string) => object | undefined = () => undefined) {
		const asked: string[] = [];
		let reads = 0;
		const options = { recordsChange: false };
		const exec = (service: string, command: string[]) => {
			const url = /fetch\("([^"]+)"/u.exec(command.at(-1) ?? "")?.[1];
			if (!url) {
				reads += options.recordsChange ? 1 : 0;
				return { status: 0, stdout: JSON.stringify({ reads }) };
			}
			const path = new URL(url).pathname;
			asked.push(`${service} ${path}`);
			const usual = path === "/api/sync/share-operations/share_earlier" ? PAUSED : REFUSAL;
			return { status: 0, stdout: JSON.stringify(answer(path) ?? usual) };
		};
		const ctx = { compose: { exec } } as unknown as ScenarioContext;
		return { asked, ctx, options };
	}
	const checkInvitation = (ctx: ScenarioContext) =>
		assertUnfinishedInvitationRefused(ctx, {
			owner: "peer-a",
			recipient: "peer-b",
			recipientIdentity,
			invitation,
			artifact: "check",
		});

	it("ask every way to continue an earlier invitation", async () => {
		const { asked, ctx } = containers();

		await checkInvitation(ctx);

		expect(asked).toEqual([
			"peer-a /api/sync/share-operations/share_earlier",
			"peer-a /api/sync/project-invites/share_earlier/reconcile",
			"peer-a /api/sync/project-invites/share_earlier/provision",
			"peer-a /api/sync/share-operations/share_earlier/advance",
			"peer-b /api/sync/invites/inspect",
			"peer-b /api/sync/invites/import",
			"peer-b /v1/invites/inspect",
			"peer-b /v1/join",
			"peer-a /v1/admin/project-invites/share_earlier",
		]);
	});

	it("fail when any one of those is allowed", async () => {
		const { asked, ctx } = containers();
		await checkInvitation(ctx);

		for (const allowed of asked.map((entry) => entry.split(" ")[1])) {
			const open = containers((path) => (path === allowed ? { status: 200, body: {} } : undefined));
			await expect(checkInvitation(open.ctx), allowed).rejects.toThrow();
		}
	});

	it("fail when a refusal still changed something", async () => {
		const { ctx, options } = containers();
		options.recordsChange = true;

		await expect(
			assertUnfinishedSharePaused(ctx, {
				owner: "peer-a",
				operationId: "share_earlier",
				artifact: "check",
			}),
		).rejects.toThrow("changed something");
	});

	it.each(["/api/sync/project-invites/preview", "/api/sync/project-invites"])(
		"fail when a new invitation gets past %s",
		async (allowed) => {
			const check = (ctx: ScenarioContext) =>
				assertNewInvitationRefused(ctx, {
					owner: "peer-a",
					projects: [{ workspace_identity: PROJECT, display_project: "api" }],
					teammateName: "Mate",
					artifact: "check",
				});
			await check(containers().ctx);

			const open = containers((path) => (path === allowed ? { status: 200, body: {} } : undefined));
			await expect(check(open.ctx)).rejects.toThrow("not refused as paused");
		},
	);
});
