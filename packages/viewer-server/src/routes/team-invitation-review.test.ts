import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "@codemem/core";
import { CoordinatorAccessEditError, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addTeam, adoptedCoordinator } from "../../../core/src/adopted-coordinator-test-fixture.js";
import { servesSpaceInvitations } from "./space-invitation-review.js";
import { teamInvitationAdminRoutes } from "./team-invitations.js";

vi.mock("@codemem/core", async (original) => {
	const actual = await original<typeof core>();
	return {
		...actual,
		coordinatorReviewInvitedPersonAction: vi.fn(),
		coordinatorApproveInvitedPersonAction: vi.fn(),
		coordinatorReviewInvitedSpaceAction: vi.fn(),
		coordinatorApproveInvitedSpaceAction: vi.fn(),
	};
});

const review = vi.mocked(core.coordinatorReviewInvitedPersonAction);
const approve = vi.mocked(core.coordinatorApproveInvitedPersonAction);
const spaceReview = vi.mocked(core.coordinatorReviewInvitedSpaceAction);
const spaceApprove = vi.mocked(core.coordinatorApproveInvitedSpaceAction);
const ONE = "/api/sync/team-invitations/team-a/invitation-a";
const SPACE = "/api/sync/space-invitations/group-a/space-a/invitation-a";

let directory: string;
let store: MemoryStore;
let app: ReturnType<typeof teamInvitationAdminRoutes>;

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "team-invitation-review-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	const coordinator = await adoptedCoordinator({
		directory,
		groupId: "group-a",
		deviceIds: ["phone"],
		spaces: { "space-a": ["phone"] },
	});
	addTeam(coordinator, { groupId: "group-a", teamId: "team-a", scopeIds: ["space-a"] });
	const { device, remoteUrl, adminSecret } = coordinator.target;
	vi.stubEnv("CODEMEM_KEYS_DIR", device.keysDir);
	store = new MemoryStore(device.dbPath);
	app = teamInvitationAdminRoutes(() => store, {
		readCoordinatorConfig: () =>
			({
				syncCoordinatorUrl: remoteUrl,
				syncCoordinatorAdminSecret: adminSecret,
				syncCoordinatorGroups: ["group-a"],
			}) as never,
	});
});

afterEach(() => {
	store.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	review.mockReset();
	approve.mockReset();
	spaceReview.mockReset();
	spaceApprove.mockReset();
	rmSync(directory, { recursive: true, force: true });
});

async function post(action: string, body: object = {}, on = ONE) {
	const response = await app.request(`${on}/${action}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const view = (overrides: object = {}) =>
	({
		person: "first_time",
		identityId: "identity-new",
		device: { name: "Laptop", shortKey: "SHA256:aaaaaaaa...bbbbbbbb" },
		teamName: null,
		digest: "digest",
		approval: null,
		contents: { deviceMode: "reviewed_allowlist" },
		scopes: [{ scopeId: "space-a", gains: ["device-new"], loses: [] }],
		archivedScopeIds: [],
		projects: [{ scopeId: "space-a", projects: [{ projectName: "garden" }] }],
		currentScopes: [],
		warnings: [{ message: "A warning" }],
		needsUpgradeConfirmation: true,
		...overrides,
	}) as never;

const failure = (code: string, options: object = {}) =>
	new CoordinatorAccessEditError(409, code, options);

describe("reviewing an invited person", () => {
	it("names the Spaces and the new device, and asks about this Team", async () => {
		review.mockResolvedValue(view());

		const { body } = await post("review");

		expect(body).toMatchObject({
			person: "first_time",
			name: null,
			replaces: null,
			reviewedDevicesOnly: true,
			spaces: [
				{ spaceId: "space-a", name: "space-a", gains: [{ name: "Laptop" }], projects: ["garden"] },
			],
			warnings: ["A warning"],
			needsUpgradeConfirmation: true,
		});
		expect(review.mock.calls[0]?.[1]).toMatchObject({
			groupId: "group-a",
			teamId: "team-a",
			invitationId: "invitation-a",
		});
	});

	it("gives a short ID beside this device's name for a known person", async () => {
		const known = `identity-invited-${"5e".repeat(16)}`;
		const add = store.db.prepare(
			`INSERT INTO actors (actor_id, display_name, is_local, status, created_at, updated_at)
			 VALUES (?, 'Old name', 0, 'active', 'now', 'now')`,
		);
		for (const id of [known, `identity-invited-${"7a".repeat(16)}`]) add.run(id);
		review.mockResolvedValue(
			view({
				person: "known",
				identityId: known,
				currentScopes: [{ scopeId: "space-a", archived: true }],
				archivedScopeIds: ["space-a"],
			}),
		);

		const response = await post("review");

		expect(response.body).not.toHaveProperty("identityId");
		expect(response).toMatchObject({
			body: {
				shortId: "5e5e5e5e",
				name: "Old name",
				currentSpaces: [{ name: "space-a", archived: true }],
				archivedSpaces: ["space-a"],
			},
		});
	});

	it("offers to replace only an approval that no longer matches", async () => {
		const approval = { approvalId: "approval", approvedAt: "now", needsApprovalAgain: true };
		review.mockResolvedValue(view({ approval }));

		await expect(post("review")).resolves.toMatchObject({ body: { replaces: "approval" } });

		review.mockResolvedValue(view({ approval: { ...approval, needsApprovalAgain: false } }));
		await expect(post("review")).resolves.toMatchObject({ body: { replaces: null } });
	});

	it.each([
		[
			"its advice",
			failure("team_name_missing", { guidance: "Approve on a device that shows the name." }),
			"Approve on a device that shows the name.",
		],
		[
			"that it changed",
			failure("approval_plan_changed"),
			"This invitation changed while you were reviewing it. Review it again.",
		],
		[
			"that it is approved",
			failure("invitation_approved"),
			"This invitation was already approved. Reload the page.",
		],
	])("passes on %s when the coordinator refuses", async (_name, error, detail) => {
		review.mockRejectedValue(error);

		await expect(post("review")).resolves.toMatchObject({ status: 409, body: { detail } });
	});
});

describe("approving an invited person", () => {
	it("sends what the admin reviewed", async () => {
		approve.mockResolvedValue({ result: "waiting_for_sign_in" } as never);

		await expect(
			post("approve", { digest: "digest", adminDevicesUpgraded: true }),
		).resolves.toMatchObject({ body: { result: "waiting_for_sign_in" } });

		expect(approve.mock.calls[0]?.[1]).toMatchObject({
			digest: "digest",
			replaces: null,
			adminDevicesUpgraded: true,
		});
	});

	it("doesn't answer that an approval was saved when the invitation was already approved", async () => {
		approve.mockRejectedValue(failure("invitation_approved"));

		await expect(post("approve", { digest: "another digest" })).resolves.toMatchObject({
			status: 409,
			body: { detail: "This invitation was already approved. Reload the page." },
		});
	});

	it("says to review again when the approval may have been saved", async () => {
		approve.mockRejectedValue(failure("coordinator_unavailable", { mayHaveApplied: true }));

		await expect(post("approve", { digest: "digest" })).resolves.toMatchObject({
			body: {
				error: "space_access_unconfirmed",
				detail:
					"The coordinator didn't confirm the approval. Review the invitation again to see whether it was saved.",
			},
		});
		expect(approve).toHaveBeenCalledTimes(1);
	});

	it("approves nothing without a reviewed digest", async () => {
		await expect(post("approve")).resolves.toMatchObject({ status: 400 });
		expect(approve).not.toHaveBeenCalled();
	});
});

describe("an invitation to a Space", () => {
	const lost = (deviceId: string) => ({
		deviceId,
		identityId: "identity-new",
		ownerIdentityId: "identity-new",
		keyFingerprint: "a".repeat(64),
		ownershipBindingId: "binding",
		endedAt: "2026-01-02T00:00:00.000Z",
		recordedAs: null,
		reasons: [{ entryKind: "identity", entryId: "identity-new", reason: "entry_removed" }],
		earlierKeyFingerprint: null,
		removal: null,
		teamRemovals: [],
	});
	const spaceView = (overrides: object = {}) =>
		({
			person: "first_time",
			identityId: "identity-new",
			device: { name: "Laptop", shortKey: "SHA256:aaaaaaaa...bbbbbbbb" },
			digest: "digest",
			approval: null,
			email: "person@example.test",
			accountName: "Casey",
			projects: [{ projectName: "garden", revision: 1 }],
			devices: [{ deviceId: "device-new", name: null, access: "gains" }],
			returning: [lost("device-returns")],
			canReturn: [lost("device-stays")],
			withoutAccess: ["phone"],
			teamRemovals: [{ teamId: "team-a", removedAt: "2026-01-03T00:00:00.000Z" }],
			currentScopes: [{ scopeId: "space-a", archived: false }],
			warnings: [{ message: "A warning" }],
			needsUpgradeConfirmation: true,
			...overrides,
		}) as never;

	it("names the Space, Projects, devices, losses and Team removals", async () => {
		spaceReview.mockResolvedValue(spaceView());

		const { body } = await post("review", {}, SPACE);

		expect(body).toMatchObject({
			email: "person@example.test",
			accountName: "Casey",
			spaceName: "space-a",
			projects: ["garden"],
			devices: [{ name: "Laptop", access: "gains" }],
			lost: [
				{ deviceId: "device-returns", picked: true, endedAt: "2026-01-02T00:00:00.000Z" },
				{ deviceId: "device-stays", picked: false },
			],
			returning: ["device-returns"],
			withoutAccess: [{ shortId: expect.any(String) }],
			teamRemovals: [{ team: { name: expect.any(String) } }],
			currentSpaces: [{ name: "space-a" }],
			warnings: ["A warning"],
		});
		expect(spaceReview.mock.calls[0]?.[1]).toEqual({
			groupId: "group-a",
			spaceId: "space-a",
			invitationId: "invitation-a",
			spaceName: "space-a",
		});
	});

	it("passes on the devices that the admin picked", async () => {
		spaceReview.mockResolvedValue(spaceView());

		await post("review", { returning: [] }, SPACE);

		expect(spaceReview.mock.calls[0]?.[1]).toMatchObject({ returning: [] });
	});

	it("approves with the devices that the review showed, and not without them", async () => {
		spaceApprove.mockResolvedValue({ result: "added" } as never);
		const approval = { digest: "digest", adminDevicesUpgraded: true, returning: ["device-a"] };

		await expect(post("approve", approval, SPACE)).resolves.toMatchObject({
			body: { result: "added" },
		});
		expect(spaceApprove.mock.calls[0]?.[1]).toMatchObject({ ...approval, replaces: null });

		await expect(post("approve", { digest: "digest" }, SPACE)).resolves.toMatchObject({
			status: 400,
		});
		expect(spaceApprove).toHaveBeenCalledOnce();
	});

	it.each([
		[
			"that Space invitations are off",
			failure("invalid_input"),
			"Email invitations to Spaces are turned off on the coordinator.",
		],
		["its advice", failure("member_removed", { guidance: "Advice." }), "Advice."],
	])("passes on %s when the coordinator refuses", async (_name, error, detail) => {
		spaceReview.mockRejectedValue(error);

		await expect(post("review", {}, SPACE)).resolves.toMatchObject({ body: { detail } });
	});

	it("doesn't take a request limit for an answer about Space invitations", async () => {
		const limited = new CoordinatorAccessEditError(429, "rate_limited", { mayHaveApplied: false });
		spaceReview.mockRejectedValue(limited);
		const coordinator = {
			store,
			remoteUrl: "https://coordinator.invalid",
			adminSecret: "secret",
			groups: ["group-a"],
		};
		vi.stubGlobal("fetch", async () => Response.json({ items: [] }));

		await expect(
			servesSpaceInvitations({ coordinator, groupId: "group-a", spaceId: "space-a" }, "one"),
		).rejects.toBe(limited);
	});

	it("says that an approval may be saved when the coordinator didn't confirm it", async () => {
		spaceApprove.mockRejectedValue(failure("coordinator_unavailable", { mayHaveApplied: true }));

		await expect(
			post("approve", { digest: "digest", returning: [] }, SPACE),
		).resolves.toMatchObject({ body: { error: "space_access_unconfirmed" } });
	});
});
