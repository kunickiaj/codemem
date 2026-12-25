/* Share exact Projects is paused: no caller can create, accept, resume or retry one of these
 * shares, and a refusal writes nothing. */
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	coordinatorCreateInviteAction,
	coordinatorImportInviteAction,
} from "./coordinator-actions.js";
import { encodeInvitePayload } from "./coordinator-invites.js";
import {
	exactShareAcceptance,
	exactSharePlan,
	seedExactShare,
	seedShareIdentity,
	UNFINISHED_SHARE_STATES,
} from "./exact-share-test-fixtures.js";
import { EXACT_PROJECT_SHARES_PAUSED, ProjectSharesPausedError } from "./project-share-policy.js";
import { persistShareOperation, reconcileShareOperationAcceptance } from "./share-operation.js";
import { projectShareLifecycle } from "./share-operation-lifecycle.js";
import { executeShareProvisioning } from "./share-provisioning.js";
import { initTestSchema } from "./test-utils.js";

let db: InstanceType<typeof Database>;
let directory: string;
const network = vi.fn(async () => Response.json({ ok: true }));

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-share-pause-"));
	vi.stubGlobal("fetch", network);
	network.mockClear();
	db = new Database(":memory:");
	initTestSchema(db);
	seedShareIdentity(db, "identity-owner", { isLocal: true });
	seedShareIdentity(db, "identity-mate");
});
afterEach(() => {
	db.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

/** Runs the request and expects the stored bytes and the connection's write count not to change. */
async function withoutWrites<T>(request: () => T | Promise<T>): Promise<T> {
	const totalChanges = () => db.prepare("SELECT total_changes()").pluck().get();
	const before = { bytes: db.serialize(), changes: totalChanges() };
	try {
		return await request();
	} finally {
		expect(totalChanges()).toBe(before.changes);
		expect(db.serialize().equals(before.bytes)).toBe(true);
	}
}

const projectInvite = {
	groupId: "group",
	policy: "auto_admit",
	ttlHours: 1,
	operationId: exactSharePlan().operationId,
	reviewedProjectSetDigest: exactSharePlan().reviewedProjectSetDigest,
	inviterActorId: "identity-owner",
	inviterDisplayName: "Owner",
	inviterDeviceId: "owner-device",
	pendingPersonId: "identity-mate",
	projectSummaries: [{ display_name: "api", existing_memory_count: 1 }],
	projectIntent: exactShareAcceptance().projects,
};

describe("new exact shares", () => {
	it("is paused in this version", () => expect(EXACT_PROJECT_SHARES_PAUSED).toBe(true));

	it.each([
		["through a coordinator", { remoteUrl: "https://coord.example.test", adminSecret: "secret" }],
		["in a local coordinator database", { remoteUrl: "", adminSecret: "" }],
	])("refuses to create the invitation %s", async (_where, target) => {
		const dbPath = join(directory, "coordinator.sqlite");
		const create = coordinatorCreateInviteAction({
			...projectInvite,
			...target,
			coordinatorUrl: "https://coord.example.test",
			dbPath,
		});

		await expect(create).rejects.toThrow(ProjectSharesPausedError);
		expect(network).not.toHaveBeenCalled();
		expect(existsSync(dbPath)).toBe(false);
	});

	it("refuses to create the invitation by its kind alone", async () => {
		const create = coordinatorCreateInviteAction({
			groupId: "group",
			policy: "auto_admit",
			ttlHours: 1,
			inviteKind: "project_share",
			remoteUrl: "https://coord.example.test",
			adminSecret: "secret",
		});

		await expect(create).rejects.toThrow(ProjectSharesPausedError);
		expect(network).not.toHaveBeenCalled();
	});

	it("refuses to save the share", async () => {
		await withoutWrites(() =>
			expect(() =>
				persistShareOperation(db, exactSharePlan(), { inviteId: "invite", tokenDigest: "digest" }),
			).toThrow(ProjectSharesPausedError),
		);
	});
});

describe("accepting an exact share", () => {
	it("refuses before it makes a device key, a database or a request", async () => {
		const accept = coordinatorImportInviteAction({
			inviteValue: encodeInvitePayload({
				v: 1,
				kind: "coordinator_team_invite",
				coordinator_url: "https://coord.example.test",
				group_id: "group",
				policy: "auto_admit",
				token: "join-token",
				expires_at: "2099-01-01T00:00:00.000Z",
				team_name: "Team",
				operation_id: exactSharePlan().operationId,
			}),
			dbPath: join(directory, "mem.sqlite"),
			keysDir: join(directory, "keys"),
			configPath: join(directory, "config.json"),
			recipientActorId: "identity-mate",
			recipientDisplayName: "Mate",
			confirmCoordinatorJoin: true,
		});

		await expect(accept).rejects.toThrow(ProjectSharesPausedError);
		expect(network).not.toHaveBeenCalled();
		expect(readdirSync(directory)).toEqual([]);
	});

	it.each([...UNFINISHED_SHARE_STATES, "active"])(
		"records no acceptance for a share in %s",
		async (state) => {
			seedExactShare(db, state);

			await withoutWrites(() =>
				expect(() => reconcileShareOperationAcceptance(db, exactShareAcceptance())).toThrow(
					ProjectSharesPausedError,
				),
			);
		},
	);
});

describe("finishing an exact share", () => {
	it.each([...UNFINISHED_SHARE_STATES, "active", "revoking", "revoked", "cancelled"])(
		"runs no step for a share in %s",
		async (state) => {
			const operationId = seedExactShare(db, state);
			const effect = vi.fn(async () => {
				throw new Error("a paused share reached an effect");
			});
			const provision = () =>
				executeShareProvisioning(
					db,
					{ operationId, initiatingDeviceId: "owner-device" },
					{
						beforeStep: effect,
						createOrGetBoundary: effect,
						grantMembership: effect,
						supportsReassignScope: effect,
						refreshAuthorization: effect,
						recordProjectSpaces: effect,
						runInitialSync: effect,
					},
				);

			await withoutWrites(() => expect(provision()).rejects.toThrow(ProjectSharesPausedError));
			expect(effect).not.toHaveBeenCalled();
		},
	);
});

describe("how a paused share is shown", () => {
	const shown = (state: string) =>
		projectShareLifecycle({
			state,
			personName: "Mate",
			deviceName: "Mate laptop",
			deviceLastSeenAt: null,
			inviteLink: "codemem://join?invite=open",
			now: "2026-12-24T00:00:00.000Z",
			steps: [],
		});

	it("says the person can't accept an open invitation", () => {
		expect(shown("waiting_for_acceptance")).toEqual({
			lifecycle: "paused",
			label: "Paused",
			explanation:
				"Invitations to specific Projects are paused in this version, so Mate can't accept this one.",
			primaryAction: null,
			failureCode: null,
		});
	});

	it.each(UNFINISHED_SHARE_STATES.slice(1))(
		"says setup won't continue for a share in %s",
		(state) => {
			expect(shown(state)).toMatchObject({
				lifecycle: "paused",
				explanation: expect.stringContaining("setup for Mate won't continue"),
				primaryAction: null,
			});
		},
	);

	it.each([
		["active", "Up to date"],
		["revoking", "Removing future access"],
		["revoked", "Access removed"],
		["cancelled", "Invitation cancelled"],
	])("keeps the label of a share in %s and offers no action", (state, label) => {
		expect(shown(state)).toMatchObject({ lifecycle: state, label, primaryAction: null });
	});
});
