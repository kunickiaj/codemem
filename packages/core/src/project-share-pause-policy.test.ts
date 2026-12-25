/* Accepting an exact share also made its recipient a recipient of the Project, which scheduled
 * reconciliation acts on by itself. While these shares are paused it must not finish one that way,
 * and everything else it does for the same Project must go on. */
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	exactSharePlan,
	folderSharePlan,
	mergeRecipientRows,
	OTHER_PROJECT,
	reconcileTwice,
	SHARED_PROJECT,
	seedAcceptedRecipients,
	seedExactShare,
	seedFolderSession,
	seedProjectRecipient,
	seedSecondDevice,
	seedShareIdentity,
	UNFINISHED_SHARE_STATES,
} from "./exact-share-test-fixtures.js";
import { legacyRecipientPolicyDigest } from "./recipient-policy-identifiers.js";
import {
	listRecipientPolicyReview,
	resolveRecipientPolicyReview,
} from "./recipient-policy-review.js";
import { initTestSchema } from "./test-utils.js";

const SCOPE = "managed-project-scope";
const FOLDER = "/work/api";
const BASE_TIME = Date.parse("2026-12-24T10:00:00.000Z");
const at = (offset = 0) => new Date(BASE_TIME + offset).toISOString();
const ACCEPTED_STATES = UNFINISHED_SHARE_STATES.filter(
	(state) => state !== "waiting_for_acceptance",
);

let db: InstanceType<typeof Database>;

/** A Project that already has its Space, shared by its owner. */
beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	seedShareIdentity(db, "identity-owner", { isLocal: true, deviceIds: ["owner-device"] });
	seedShareIdentity(db, "identity-mate", { deviceIds: ["mate-device"] });
	seedShareIdentity(db, "identity-friend", { deviceIds: ["friend-device"] });
	seedProjectRecipient(db, "identity-owner");
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
		group_id, membership_epoch, status, created_at, updated_at)
		VALUES (?, 'api', 'managed_project', 'coordinator', 'coord', 'group', 1, 'active', ?, ?)`).run(
		SCOPE,
		at(),
		at(),
	);
	db.prepare(`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id,
		priority, source, created_at, updated_at) VALUES (?, ?, ?, 1000, 'test', ?, ?)`).run(
		SHARED_PROJECT,
		SHARED_PROJECT,
		SCOPE,
		at(),
		at(),
	);
});
afterEach(() => db.close());

/** Runs two passes against a coordinator whose Space has these members. */
const reconcile = (active: string[]) =>
	reconcileTwice(db, { projectId: SHARED_PROJECT, scopeId: SCOPE, active });
const addSecondDevice = (person: "mate" | "owner") => seedSecondDevice(db, person);

it.each(ACCEPTED_STATES)("adds nobody for an accepted share in %s", async (state) => {
	seedExactShare(db, state);
	seedProjectRecipient(db, "identity-mate");

	const { members, second, effects } = await reconcile(["owner-device"]);

	expect(members).toEqual(["owner-device"]);
	expect(effects.grant).not.toHaveBeenCalled();
	expect(effects.revoke).not.toHaveBeenCalled();
	// The Project settles, so it isn't retried or reported as a problem because of the share.
	expect(second).toMatchObject({ status: "active", safeErrorCode: null });
});

it("removes, adds and keeps everyone else in the same pass", async () => {
	seedExactShare(db, "accepted");
	seedProjectRecipient(db, "identity-mate");
	seedProjectRecipient(db, "identity-friend", { provenance: "user" });

	const { members, first } = await reconcile(["owner-device", "removed-device"]);

	expect(members).toEqual(["friend-device", "owner-device"]);
	expect(first).toMatchObject({
		revokedDeviceIds: ["removed-device"],
		grantedDeviceIds: ["friend-device"],
	});
});

it("keeps access that the share already gave", async () => {
	seedExactShare(db, "provisioning");
	seedProjectRecipient(db, "identity-mate");

	const { members, effects } = await reconcile(["mate-device", "owner-device"]);

	expect(members).toEqual(["mate-device", "owner-device"]);
	expect(effects.revoke).not.toHaveBeenCalled();
});

it("still removes that access when the owner removes the person", async () => {
	seedExactShare(db, "provisioning");
	seedProjectRecipient(db, "identity-mate");
	db.prepare("UPDATE project_recipients SET status = 'revoked' WHERE recipient_id = ?").run(
		"identity-mate",
	);

	const { members } = await reconcile(["mate-device", "owner-device"]);

	expect(members).toEqual(["owner-device"]);
});

it("adds another device of the person a finished share is with", async () => {
	seedExactShare(db, "active");
	seedProjectRecipient(db, "identity-mate");
	addSecondDevice("mate");

	const { members } = await reconcile(["mate-device", "owner-device"]);

	expect(members).toEqual(["mate-device", "mate-second-device", "owner-device"]);
});

it("adds that device while a second share with the same person is unfinished", async () => {
	seedExactShare(db, "active");
	const second = exactSharePlan({ inviterDeviceIds: ["owner-device", "owner-second-device"] });
	seedExactShare(db, "accepted", second);
	seedProjectRecipient(db, "identity-mate");
	addSecondDevice("mate");

	const { members } = await reconcile(["mate-device", "owner-device"]);

	expect(members).toContain("mate-second-device");
});

it("adds the person when a user chose them for the Project", async () => {
	seedExactShare(db, "accepted");
	seedProjectRecipient(db, "identity-mate", { provenance: "user" });

	expect((await reconcile(["owner-device"])).members).toContain("mate-device");
});

it("adds the owner's other device while a share is unfinished", async () => {
	seedExactShare(db, "accepted");
	seedProjectRecipient(db, "identity-mate");
	addSecondDevice("owner");

	expect((await reconcile(["owner-device"])).members).toEqual([
		"owner-device",
		"owner-second-device",
	]);
});

it("adds nobody when merging two people rewrote how the share's recipient was added", async () => {
	seedExactShare(db, "accepted");
	seedProjectRecipient(db, "identity-mate", { provenance: "review_resolution" });

	expect((await reconcile(["owner-device"])).members).toEqual(["owner-device"]);
});

it("adds the person's device through a Team they belong to", async () => {
	seedExactShare(db, "accepted");
	seedProjectRecipient(db, "identity-mate");
	db.prepare(`INSERT INTO policy_teams(team_id, display_name, status, provenance, revision,
		migration_state, idempotency_key, created_at, updated_at)
		VALUES ('team-a', 'Team A', 'active', 'user', '1', 'user_managed', 'team:a', ?, ?)`).run(
		at(),
		at(),
	);
	db.prepare(`INSERT INTO policy_team_memberships(team_id, identity_id, role, status, provenance,
		revision, migration_state, idempotency_key, created_at, updated_at)
		VALUES ('team-a', 'identity-mate', 'member', 'active', 'user', '1', 'user_managed',
		'member:a', ?, ?)`).run(at(), at());
	seedProjectRecipient(db, "team-a", { kind: "team", provenance: "user" });

	expect((await reconcile(["owner-device"])).members).toContain("mate-device");
});

it("recognizes a share that recorded the Project by its folder", async () => {
	seedFolderSession(db, FOLDER, SHARED_PROJECT);
	seedExactShare(db, "accepted", folderSharePlan(FOLDER));
	seedProjectRecipient(db, "identity-mate", { projectId: FOLDER });

	const { members, effects } = await reconcile(["owner-device"]);

	expect(members).toEqual(["owner-device"]);
	expect(effects.grant).not.toHaveBeenCalled();
});

/** Accepts a share of a folder, which then gets work from a second repository. */
function acceptFolderShare(state: string, repository: string = SHARED_PROJECT) {
	const plan = folderSharePlan(FOLDER);
	seedFolderSession(db, FOLDER, repository);
	seedExactShare(db, state, plan);
	seedAcceptedRecipients(db, plan);
	seedFolderSession(db, FOLDER, repository === SHARED_PROJECT ? OTHER_PROJECT : SHARED_PROJECT);
}

const mergeRecipientRow = () => mergeRecipientRows(db);

const RECIPIENT_CHANGES: Array<[string, () => void]> = [
	["as it was", () => {}],
	["after a merge", mergeRecipientRow],
];

describe("a share of a folder that stopped naming one Project", () => {
	it("adds nobody while the share is unfinished", async () => {
		acceptFolderShare("accepted");

		const { members, second, effects } = await reconcile(["owner-device"]);

		expect(members).toEqual(["owner-device"]);
		expect(effects.grant).not.toHaveBeenCalled();
		expect(second).toMatchObject({ status: "active", safeErrorCode: null });
	});

	it("keeps the device that has access and adds no other", async () => {
		acceptFolderShare("provisioning");
		addSecondDevice("mate");

		const { members, effects } = await reconcile(["mate-device", "owner-device"]);

		expect(members).toEqual(["mate-device", "owner-device"]);
		expect(effects.revoke).not.toHaveBeenCalled();
	});

	it("adds nobody after the person was merged with another", async () => {
		acceptFolderShare("accepted");
		mergeRecipientRow();

		expect((await reconcile(["owner-device"])).members).toEqual(["owner-device"]);
	});

	it("adds the person when the owner added them again", async () => {
		acceptFolderShare("accepted");
		db.prepare(`UPDATE project_recipients SET provenance = 'user', source_fingerprint = NULL
			WHERE recipient_id = 'identity-mate'`).run();

		expect((await reconcile(["owner-device"])).members).toContain("mate-device");
	});

	it.each(RECIPIENT_CHANGES)(
		"doesn't affect the folder's other Project, with the recipient %s",
		async (_, change) => {
			acceptFolderShare("accepted", OTHER_PROJECT);
			seedProjectRecipient(db, "identity-mate", { acceptedAt: at(-1) });
			change();

			expect((await reconcile(["owner-device"])).members).toContain("mate-device");
		},
	);
});

/** The owner reviews who already has the Project and picks this person, and the rows an earlier
 * version wrote when it applied that choice are stored. */
function applyReviewedChoice(): void {
	db.prepare("DELETE FROM identity_devices WHERE identity_id = 'identity-mate'").run();
	const session = db
		.prepare("INSERT INTO sessions(started_at, cwd, project, git_remote) VALUES (?, ?, 'api', ?)")
		.run(at(), FOLDER, SHARED_PROJECT).lastInsertRowid;
	db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active, created_at,
		updated_at, visibility, project, scope_id)
		VALUES (?, 'discovery', 'api', 'body', 1, ?, ?, 'shared', 'api', ?)`).run(
		session,
		at(),
		at(),
		SCOPE,
	);
	for (const [deviceId, identityId] of [
		["mate-device", "identity-mate"],
		["unknown-device", null],
	]) {
		db.prepare(
			"INSERT INTO sync_peers(peer_device_id, name, actor_id, created_at) VALUES (?, ?, ?, ?)",
		).run(deviceId, deviceId, identityId, at());
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, status, membership_epoch,
			updated_at) VALUES (?, ?, 'active', 1, ?)`).run(SCOPE, deviceId, at());
	}
	const context = { localActorId: "identity-owner", localDeviceId: "owner-device", now: at };
	const item = listRecipientPolicyReview(db, context).reviewItems.find(({ options }) =>
		options.some(({ decision }) => decision === "choose_recipients"),
	);
	if (!item) throw new Error("review item missing");
	resolveRecipientPolicyReview(db, context, {
		reviewItemId: item.reviewItemId,
		sourceFingerprint: item.sourceFingerprint,
		decision: "choose_recipients",
		decisionInput: { recipientIds: ["identity-mate"] },
	});
	const key = legacyRecipientPolicyDigest("recipient-policy-project-recipient-idempotency-v2", {
		identity: [SHARED_PROJECT, "identity", "identity-mate"],
		provenance: "review_resolution",
		sourceFingerprint: item.sourceFingerprint,
	});
	// Only the recipient row's key matters to the pause. The device row just has to exist.
	db.prepare(`INSERT INTO identity_devices(device_id, identity_id, display_name, status,
		provenance, revision, migration_state, source_fingerprint, idempotency_key, created_at,
		updated_at) VALUES ('mate-device', 'identity-mate', 'mate-device', 'active',
		'review_resolution', '1', 'projected', ?, 'device:mate-device', ?, ?)`).run(
		item.sourceFingerprint,
		at(),
		at(),
	);
	db.prepare(`INSERT INTO project_recipients(canonical_project_identity, recipient_kind,
		recipient_id, status, provenance, policy_revision, migration_state, source_fingerprint,
		idempotency_key, created_at, updated_at) VALUES (?, 'identity', 'identity-mate', 'active',
		'review_resolution', '1', 'projected', ?, ?, ?, ?)`).run(
		SHARED_PROJECT,
		item.sourceFingerprint,
		key,
		at(),
		at(),
	);
}

describe("a person the owner picked in a review", () => {
	const membersWithUnfinishedShare = async () => {
		seedExactShare(db, "accepted");
		seedAcceptedRecipients(db);
		addSecondDevice("mate");
		return (await reconcile(["mate-device", "owner-device"])).members;
	};
	const changeRecipient = (values: string) =>
		db.prepare(`UPDATE project_recipients SET ${values} WHERE recipient_id = 'identity-mate'`);

	it("still gets another device added while a share with them is unfinished", async () => {
		applyReviewedChoice();

		expect(await membersWithUnfinishedShare()).toContain("mate-second-device");
	});

	it("still does for the keys an older release wrote", async () => {
		applyReviewedChoice();
		changeRecipient("idempotency_key = ?").run(
			legacyRecipientPolicyDigest("recipient-policy-project-recipient-idempotency-v1", [
				SHARED_PROJECT,
				"identity",
				"identity-mate",
			]),
		);

		expect(await membersWithUnfinishedShare()).toContain("mate-second-device");
	});

	it("doesn't after merging them with another person", async () => {
		applyReviewedChoice();
		mergeRecipientRow();

		expect(await membersWithUnfinishedShare()).not.toContain("mate-second-device");
	});

	it("doesn't when the review isn't saved here", async () => {
		applyReviewedChoice();
		db.prepare("DELETE FROM recipient_policy_review_resolutions").run();

		expect(await membersWithUnfinishedShare()).not.toContain("mate-second-device");
	});

	it("doesn't when the review added someone else", async () => {
		applyReviewedChoice();
		changeRecipient("idempotency_key = ?").run("migrated:identity-friend");

		expect(await membersWithUnfinishedShare()).not.toContain("mate-second-device");
	});
});

it.each([
	["Project", SHARED_PROJECT, FOLDER],
	["folder", FOLDER, SHARED_PROJECT],
])(
	"adds a person the owner chose by the %s when a share names it the other way",
	async (_, chosen, shared) => {
		seedFolderSession(db, FOLDER, SHARED_PROJECT);
		seedExactShare(db, "accepted", folderSharePlan(shared));
		seedProjectRecipient(db, "identity-mate", { projectId: chosen, provenance: "user" });
		seedProjectRecipient(db, "identity-mate", { projectId: shared });

		expect((await reconcile(["owner-device"])).members).toContain("mate-device");
	},
);
