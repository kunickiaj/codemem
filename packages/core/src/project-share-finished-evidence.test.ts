/* While a share with someone is unfinished, their new devices get a Project only through a share of
 * that same Project that finished. The real code creates, accepts and provisions the shares here,
 * so the rows are the ones it leaves. The pause is off only while it does. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	exactShareAcceptance,
	exactSharePlan,
	mergeRecipientRows,
	OTHER_PROJECT,
	reconcileTwice,
	SHARED_PROJECT,
	seedFolderSession,
	seedSecondDevice,
	seedShareIdentity,
} from "./exact-share-test-fixtures.js";
import { pausedShareRecipientIds } from "./project-share-pause.js";
import {
	commitRecipientPolicyEdges,
	previewRecipientPolicyEdges,
} from "./recipient-policy-edges.js";
import {
	inviteTokenDigest,
	persistShareOperation,
	reconcileShareOperationAcceptance,
} from "./share-operation.js";
import {
	executeShareProvisioning,
	type ShareProvisioningDependencies,
} from "./share-provisioning.js";
import { initTestSchema } from "./test-utils.js";

const pause = vi.hoisted(() => ({ on: true }));
vi.mock("./project-share-policy.js", async (original) => ({
	...(await original<typeof import("./project-share-policy.js")>()),
	get EXACT_PROJECT_SHARES_PAUSED() {
		return pause.on;
	},
}));

const THIRD_PROJECT = "https://git.example.invalid/acme/third.git";
const OWNER_DEVICES = ["owner-device", "owner-second-device"];
const RECIPIENTS: Array<[string, () => void]> = [
	["as it was", () => {}],
	["after a merge", () => mergeRecipientRows(db)],
];

let db: InstanceType<typeof Database>;
let folder: string;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-20T00:00:00.000Z") });
	folder = realpathSync(mkdtempSync(join(tmpdir(), "codemem-finished-share-")));
	db = new Database(":memory:");
	initTestSchema(db);
	seedShareIdentity(db, "identity-owner", { isLocal: true, deviceIds: ["owner-device"] });
	seedShareIdentity(db, "identity-mate", { deviceIds: ["mate-device"] });
	db.prepare(`INSERT INTO sync_peers(peer_device_id, name, projects_include_json,
		projects_exclude_json, created_at) VALUES ('owner-second-device', 'Second', '[]', '[]', ?)`).run(
		new Date().toISOString(),
	);
	for (const project of [SHARED_PROJECT, OTHER_PROJECT, THIRD_PROJECT])
		seedFolderSession(db, `/checkouts/${project}`, project);
});
afterEach(() => {
	pause.on = true;
	vi.useRealTimers();
	db.close();
	rmSync(folder, { recursive: true, force: true });
});

const later = () => vi.setSystemTime(Date.now() + 60_000);

async function unpaused<T>(run: () => T | Promise<T>): Promise<T> {
	pause.on = false;
	try {
		return await run();
	} finally {
		pause.on = true;
	}
}

/** Points the folder at a repository without recording it, so only looking at the disk finds it. */
function checkOut(repository: string): void {
	const git = (...args: string[]) => execFileSync("git", args, { cwd: folder, stdio: "ignore" });
	git("init", "--quiet");
	git("config", "remote.origin.url", repository);
	db.prepare("INSERT INTO sessions(started_at, cwd, project) VALUES (?, ?, 'api')").run(
		new Date().toISOString(),
		folder,
	);
	later();
}

async function accept(
	projects: string[],
	{ devices = ["owner-device"] }: { devices?: string[] } = {},
): Promise<string> {
	const plan = exactSharePlan({
		inviterDeviceIds: devices,
		projects: projects.map((canonicalIdentity) => ({
			canonicalIdentity,
			displayName: "api",
			identitySource: canonicalIdentity === folder ? "cwd" : "git_remote",
			existingMemoryCount: 1,
		})),
	});
	await unpaused(() => {
		persistShareOperation(db, plan, {
			inviteId: `invite-${plan.operationId}`,
			tokenDigest: inviteTokenDigest(plan.operationId),
		});
		reconcileShareOperationAcceptance(db, {
			...exactShareAcceptance(plan),
			consumedAt: new Date().toISOString(),
		});
	});
	return plan.operationId;
}

/** Everything the coordinator and the recipient's device answer while a share is provisioned. */
function coordinator({ online }: { online: boolean }): ShareProvisioningDependencies {
	const spaces = new Map<string, string>();
	const space = (scopeId: string) => ({
		scope_id: scopeId,
		coordinator_id: "coord",
		group_id: "group",
		membership_epoch: 1,
		manifest_issuer_device_id: null,
		manifest_hash: null,
		status: "active" as const,
		created_at: new Date().toISOString(),
		updated_at: new Date().toISOString(),
	});
	return {
		createOrGetBoundary: async ({ boundaryId, displayName }) => {
			spaces.set(boundaryId, displayName);
			return {
				...space(boundaryId),
				label: displayName,
				kind: "managed_project",
				authority_type: "coordinator",
			};
		},
		grantMembership: async ({ scopeId, deviceId, role }) => ({
			...space(scopeId),
			device_id: deviceId,
			role,
			signed_manifest_json: null,
		}),
		supportsReassignScope: async () => "supported",
		recordProjectSpaces: async () => undefined,
		refreshAuthorization: async () => {
			for (const [scopeId, label] of spaces)
				db.prepare(`INSERT OR REPLACE INTO replication_scopes(scope_id, label, kind,
					authority_type, coordinator_id, group_id, membership_epoch, status, created_at,
					updated_at) VALUES (?, ?, 'managed_project', 'coordinator', 'coord', 'group', 1,
					'active', ?, ?)`).run(scopeId, label, new Date().toISOString(), new Date().toISOString());
		},
		runInitialSync: async () =>
			online
				? {
						ok: true,
						perScopeResults: [...spaces.keys()].map((id) => ({ scope_id: id, ok: true })),
					}
				: { ok: false, failureCategory: "connectivity" },
	};
}

const provision = (operationId: string, options: { online: boolean }) =>
	unpaused(() =>
		executeShareProvisioning(
			db,
			{ operationId, initiatingDeviceId: "owner-device" },
			coordinator(options),
		),
	);

async function finish(operationId: string): Promise<void> {
	await provision(operationId, { online: true });
	expect(stateOf(operationId)).toBe("active");
	later();
}

/** Provisions everything, then stops because the recipient's device is offline. */
async function stall(operationId: string): Promise<void> {
	await expect(provision(operationId, { online: false })).rejects.toThrow("waiting_for_device");
	expect(stateOf(operationId)).toBe("waiting_for_device");
	later();
}

const stateOf = (operationId: string) =>
	db.prepare("SELECT state FROM share_operations WHERE operation_id = ?").pluck().get(operationId);

const recipientRowCount = (projectId: string) =>
	db
		.prepare(`SELECT COUNT(*) FROM project_recipients
			WHERE recipient_id = 'identity-mate' AND canonical_project_identity = ?`)
		.pluck()
		.get(projectId);

/** The owner removes the person from a Project. */
function remove(projectId: string): void {
	const changes = [
		{
			canonicalProjectIdentity: projectId,
			recipient: { recipientKind: "identity" as const, identityId: "identity-mate" },
			action: "remove" as const,
		},
	];
	const { reviewedPolicyDigest } = previewRecipientPolicyEdges(db, { version: 1, changes });
	expect(
		commitRecipientPolicyEdges(db, { version: 1, changes, reviewedPolicyDigest }),
	).toMatchObject({ status: "applied", writeCount: 1 });
}

/** Whether two passes add the person's new device to the Project's Space. */
async function addsNewDevice(projectId: string): Promise<boolean> {
	expect(recipientRowCount(projectId)).toBe(1);
	const scopeId = db
		.prepare("SELECT scope_id FROM project_scope_mappings WHERE workspace_identity = ?")
		.pluck()
		.get(projectId) as string;
	seedSecondDevice(db, "mate");
	const { members, second, effects } = await reconcileTwice(db, {
		projectId,
		scopeId,
		active: ["mate-device", "owner-device"],
	});
	expect(second).toMatchObject({ status: "active", safeErrorCode: null });
	expect(effects.revoke).not.toHaveBeenCalled();
	expect(members).toEqual(expect.arrayContaining(["mate-device", "owner-device"]));
	const added = members.includes("mate-second-device");
	const granted = vi.mocked(effects.grant).mock.calls.map(([grant]) => grant.deviceId);
	expect(granted.includes("mate-second-device")).toBe(added);
	return added;
}

describe("a finished share of another Project", () => {
	it("doesn't count when both were accepted at the same time and a merge rewrote the rows", async () => {
		const finished = await accept([SHARED_PROJECT]);
		const unfinished = await accept([OTHER_PROJECT]);
		await finish(finished);
		await stall(unfinished);
		mergeRecipientRows(db);

		expect(await addsNewDevice(OTHER_PROJECT)).toBe(false);
	});

	it("doesn't count when its folder now has this Project checked out", async () => {
		checkOut(SHARED_PROJECT);
		await finish(await accept([folder]));
		checkOut(OTHER_PROJECT);
		await stall(await accept([OTHER_PROJECT]));

		expect(await addsNewDevice(OTHER_PROJECT)).toBe(false);
	});

	it("doesn't count when a later share of the folder assigned this Project to its Space", async () => {
		// It was accepted for this Project, but its Space was given to the other one.
		checkOut(OTHER_PROJECT);
		const finished = await accept([folder]);
		checkOut(SHARED_PROJECT);
		await finish(finished);
		// Earlier versions let the owner remove a Project's Space.
		db.prepare("DELETE FROM project_scope_mappings").run();
		checkOut(OTHER_PROJECT);
		await stall(await accept([folder], { devices: OWNER_DEVICES }));

		expect(await addsNewDevice(OTHER_PROJECT)).toBe(false);
	});

	it("doesn't count when an earlier share of the folder assigned this Project to its Space", async () => {
		checkOut(OTHER_PROJECT);
		await stall(await accept([folder]));
		checkOut(SHARED_PROJECT);
		await finish(await accept([folder], { devices: OWNER_DEVICES }));
		mergeRecipientRows(db);

		expect([...pausedShareRecipientIds(db, OTHER_PROJECT)]).toEqual(["identity-mate"]);
	});

	describe.each<[string, () => Promise<void>]>([
		["made the person a recipient of", async () => {}],
		[
			"was accepted after another share of",
			async () => {
				await accept([SHARED_PROJECT]);
				later();
			},
		],
	])("when it %s its first Project", (_, before) => {
		it.each([
			["still has", () => {}],
			["was removed from", () => remove(SHARED_PROJECT)],
			[
				"was merged and then removed from",
				() => {
					mergeRecipientRows(db);
					remove(SHARED_PROJECT);
				},
			],
		])(
			"doesn't count when its folder changed Project before it finished and the person %s the first one",
			async (_, change) => {
				await before();
				checkOut(SHARED_PROJECT);
				const finished = await accept([folder]);
				checkOut(OTHER_PROJECT);
				await finish(finished);
				await accept([OTHER_PROJECT]);
				change();

				expect(await addsNewDevice(OTHER_PROJECT)).toBe(false);
			},
		);
	});

	it("doesn't count when it shows no completed assignment", async () => {
		seedFolderSession(db, folder, SHARED_PROJECT);
		const finished = await accept([folder]);
		await finish(finished);
		await accept([SHARED_PROJECT]);
		db.prepare(`UPDATE share_operation_steps SET status = 'pending', completed_at = NULL
			WHERE operation_id = ? AND step_key LIKE 'project_assignment:%'`).run(finished);

		expect(await addsNewDevice(SHARED_PROJECT)).toBe(false);
	});

	it.each([["workspace_identity"], ["project_pattern"]])(
		"doesn't count when a mapping of its Space has another Project as its %s",
		async (column) => {
			seedFolderSession(db, folder, SHARED_PROJECT);
			await finish(await accept([folder]));
			await accept([SHARED_PROJECT]);
			db.prepare(`UPDATE project_scope_mappings SET ${column} = ?`).run(OTHER_PROJECT);

			expect([...pausedShareRecipientIds(db, SHARED_PROJECT)]).toEqual(["identity-mate"]);
		},
	);

	it("doesn't count for the folder itself once the folder names no Project", async () => {
		seedFolderSession(db, folder, SHARED_PROJECT);
		await finish(await accept([folder]));
		seedFolderSession(db, folder, OTHER_PROJECT);
		await accept([folder], { devices: OWNER_DEVICES });

		expect(recipientRowCount(folder)).toBe(1);
		expect([...pausedShareRecipientIds(db, folder)]).toEqual(["identity-mate"]);
	});
});

it("adds a new device without proof when the unfinished share is of another Project", async () => {
	seedFolderSession(db, folder, SHARED_PROJECT);
	const finished = await accept([folder]);
	await accept([OTHER_PROJECT]);
	await finish(finished);
	db.prepare("DELETE FROM share_operation_steps WHERE operation_id = ?").run(finished);

	expect(await addsNewDevice(SHARED_PROJECT)).toBe(true);
});

it("doesn't take an earlier removal for the owner adding the person", async () => {
	db.prepare(`INSERT INTO project_recipients(canonical_project_identity, recipient_kind,
		recipient_id, status, provenance, policy_revision, migration_state, idempotency_key,
		created_at, updated_at) VALUES (?, 'identity', 'identity-mate', 'revoked', 'user', '1',
		'user_managed', 'removed', ?, ?)`).run(
		folder,
		new Date().toISOString(),
		new Date().toISOString(),
	);
	later();
	seedFolderSession(db, folder, SHARED_PROJECT);
	await accept([SHARED_PROJECT]);

	expect([...pausedShareRecipientIds(db, SHARED_PROJECT)]).toEqual(["identity-mate"]);
});

describe.each(RECIPIENTS)(
	"a finished share of this Project, with the recipient %s",
	(_, change) => {
		it("counts when it named the Project's repository", async () => {
			await finish(await accept([SHARED_PROJECT]));
			await stall(await accept([SHARED_PROJECT], { devices: OWNER_DEVICES }));
			change();

			expect(await addsNewDevice(SHARED_PROJECT)).toBe(true);
		});

		it("counts when it named a folder that stopped naming one Project", async () => {
			seedFolderSession(db, folder, SHARED_PROJECT);
			await finish(await accept([folder]));
			await accept([SHARED_PROJECT]);
			seedFolderSession(db, folder, OTHER_PROJECT);
			change();

			expect(await addsNewDevice(SHARED_PROJECT)).toBe(true);
		});

		it.each([
			["wasn't provisioned", async () => later()],
			["assigned the Project first", stall],
		])(
			"counts when an unfinished share that %s made the person a recipient",
			async (_, advance) => {
				seedFolderSession(db, folder, SHARED_PROJECT);
				const unfinished = await accept([folder]);
				await advance(unfinished);
				await finish(await accept([folder], { devices: OWNER_DEVICES }));
				expect(stateOf(unfinished)).not.toBe("cancelled");
				seedFolderSession(db, folder, OTHER_PROJECT);
				change();

				expect(await addsNewDevice(SHARED_PROJECT)).toBe(true);
			},
		);

		it("counts when it named the repository beside a folder that changed Project", async () => {
			checkOut(OTHER_PROJECT);
			const finished = await accept([folder, SHARED_PROJECT]);
			checkOut(THIRD_PROJECT);
			await finish(finished);
			await accept([SHARED_PROJECT]);
			change();

			expect(await addsNewDevice(SHARED_PROJECT)).toBe(true);
		});

		// What the folder named at that moment isn't recorded, so the new device waits either way.
		describe.each([
			["the person already had another Project", SHARED_PROJECT, []],
			["it also shared another Project", THIRD_PROJECT, [THIRD_PROJECT]],
		])("doesn't count when %s", (_, another, alsoShared) => {
			it.each([
				["this Project", OTHER_PROJECT],
				["the other one", another],
			])("and its folder named %s when it was accepted", async (_, named) => {
				if (alsoShared.length === 0) await finish(await accept([another]));
				checkOut(OTHER_PROJECT);
				await accept([folder]);
				checkOut(named);
				const finished = await accept([folder, ...alsoShared], { devices: OWNER_DEVICES });
				checkOut(OTHER_PROJECT);
				await finish(finished);
				change();

				expect(await addsNewDevice(OTHER_PROJECT)).toBe(false);
			});
		});
	},
);

it.each([
	["counts", "as it was", () => {}, true],
	["doesn't count", "after a merge", () => mergeRecipientRows(db), false],
])(
	"a finished share that made the person a recipient of two Projects %s, with the recipient %s",
	async (_, __, change, added) => {
		seedFolderSession(db, folder, SHARED_PROJECT);
		await finish(await accept([folder, THIRD_PROJECT]));
		await accept([SHARED_PROJECT]);
		change();

		expect(await addsNewDevice(SHARED_PROJECT)).toBe(added);
	},
);
