import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	prepare as prepareFirstTime,
	TEAM_NAME,
} from "./coordinator-first-time-invitation-plan-test-harness.js";
import { FIRST_TIME_SPACE_REFUSAL_MESSAGES } from "./coordinator-first-time-invitation-space-plan.js";
import { claimedSpace } from "./coordinator-first-time-invitation-space-plan-test-harness.js";
import { personSignInApp } from "./coordinator-person-invitation-app-test-harness.js";
import { SPACE_INVITATION_REFUSAL_MESSAGES } from "./coordinator-person-invitation-review.js";
import {
	coordinatorApproveInvitedPersonAction,
	coordinatorApproveInvitedSpaceAction,
	coordinatorListWaitingApprovalsAction,
	coordinatorReviewInvitedPersonAction,
	coordinatorReviewInvitedSpaceAction,
	type InvitedPersonReviewView,
	type InvitedSpaceReviewView,
	type InvitedSpaceTarget,
} from "./coordinator-person-invitation-review-client.js";
import type { Setup } from "./coordinator-person-invitation-sign-in-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";
import {
	lostEarlier,
	prepare as prepareKnown,
} from "./coordinator-person-invitation-team-approval-test-harness.js";
import type { AccessAdminTarget } from "./coordinator-signed-admin-request.js";
import { connect } from "./db.js";
import { ensureDeviceIdentity } from "./sync-identity.js";
import { initTestSchema } from "./test-utils.js";

const PREPARE = { known: prepareKnown, first_time: prepareFirstTime };
type Person = keyof typeof PREPARE;
type Answer = Record<string, unknown>;

let directory: string;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-invitation-review-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

/** An admin device with a key and store of its own, enrolled in the group. */
async function adminDevice(setup: Setup, adminSecret: string): Promise<AccessAdminTarget> {
	const dbPath = join(directory, "device.sqlite");
	const keysDir = join(directory, "keys");
	const db = connect(dbPath);
	try {
		initTestSchema(db);
		const [deviceId, fingerprint] = ensureDeviceIdentity(db, { keysDir });
		const publicKey = db.prepare("SELECT public_key FROM sync_device").pluck().get() as string;
		const store = setup.storeFactory();
		await store.enrollDevice("adopted", { deviceId, publicKey, fingerprint });
		await store.close();
		const device = { deviceId, dbPath, keysDir };
		return { remoteUrl: "https://coordinator.invalid", adminSecret, device };
	} finally {
		db.close();
	}
}

/** The coordinator that this admin device asks. `change` edits an answer. */
async function asking(setup: Setup) {
	const { app, secret } = await personSignInApp(setup.storeFactory, { reviews: true });
	const target = await adminDevice(setup, secret);
	const edits: { change?: (answer: Answer) => Answer } = {};
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		const response = await app.request(url, init);
		if (!edits.change) return response;
		const answer = edits.change((await response.json()) as Answer);
		return Response.json(answer, { status: response.status });
	});
	return { target, edits };
}

/** One waiting person, and the coordinator that this admin device asks. */
async function waitingPerson(setup: Setup, kind: Person) {
	const context = await PREPARE[kind](setup);
	const { target, edits } = await asking(setup);
	const person = {
		groupId: "adopted",
		invitationId: context.id,
		teamId: "team-adopted",
		teamName: TEAM_NAME,
	};
	const review = () => coordinatorReviewInvitedPersonAction(target, person);
	const approve = ({ digest, approval }: InvitedPersonReviewView, upgraded = true) =>
		coordinatorApproveInvitedPersonAction(target, {
			...person,
			digest,
			replaces: approval?.approvalId ?? null,
			adminDevicesUpgraded: upgraded,
		});
	const waiting = () => coordinatorListWaitingApprovalsAction(target, person);
	return { context, target, person, edits, review, approve, waiting };
}

const withPerson = (
	kind: Person,
	check: (waiting: Awaited<ReturnType<typeof waitingPerson>>) => Promise<void>,
) => withSqliteCoordinator(async (setup) => check(await waitingPerson(setup, kind)));

describe("against a coordinator", () => {
	it("reviews and adds a known person", () =>
		withPerson("known", async ({ person, review, approve, waiting }) => {
			const shown = await review();
			expect(shown).toMatchObject({
				...person,
				person: "known",
				device: { name: "Laptop", shortKey: expect.any(String) },
				addedIdentityIds: [shown.identityId],
				scopes: [{ scopeId: "space-active", unchanged: ["device-other"] }],
				projects: [{ scopeId: "space-active", projects: [] }],
				currentScopes: [],
				needsUpgradeConfirmation: true,
				approval: null,
			});
			await expect(approve(shown, false)).rejects.toMatchObject({
				status: 409,
				code: "upgrade_confirmation_required",
				guidance: "Confirm that codemem is up to date on every admin device, then approve again.",
				mayHaveApplied: false,
			});
			expect(await approve(shown)).toEqual({
				result: "added",
				identityId: shown.identityId,
				commitId: expect.any(String),
			});
			await expect(approve(shown)).rejects.toMatchObject({
				code: "invitation_approved",
				message: expect.not.stringContaining("already approved"),
				guidance: "This invitation was already approved.",
			});
			expect(await waiting()).toEqual([]);
		}));

	it("reviews and approves a first-time person, who then waits", () =>
		withPerson("first_time", async ({ target, person, review, approve, waiting }) => {
			const shown = await review();
			expect(shown).toMatchObject({ person: "first_time", approval: null });
			const approved = await approve(shown);
			expect(approved).toMatchObject({ result: "waiting_for_sign_in" });
			expect(await approve(shown)).toEqual(approved);
			const { approvalId, expiresAt } = approved as Extract<typeof approved, { expiresAt: string }>;
			const saved = {
				approvalId,
				approvedByDeviceId: target.device.deviceId,
				approvedAt: expect.any(String),
			};
			expect(await waiting()).toEqual([{ ...saved, invitationId: person.invitationId, expiresAt }]);
			expect((await review()).approval).toEqual({ ...saved, needsApprovalAgain: false });
		}));

	it("shows the Spaces that a first-time person's device can already read", () =>
		withPerson("first_time", async ({ edits, review }) => {
			const current_scopes = [{ scope_id: "space-other", archived: true }];
			edits.change = (answer) => ({ ...answer, current_scopes });
			expect((await review()).currentScopes).toEqual([{ scopeId: "space-other", archived: true }]);
		}));
});

describe("answers that don't fit the request", () => {
	const SAVED = {
		approval_id: "approval",
		approved_by_device_id: "device-admin",
		approved_at: "2026-01-01T00:00:00.000Z",
		needs_approval_again: false,
	};
	const named = (device: Answer) => (answer: Answer) => ({
		...answer,
		device: { ...(answer.device as Answer), ...device },
	});
	const FOREIGN: readonly [string, (answer: Answer) => Answer][] = [
		["another invitation", (answer) => ({ ...answer, invitation_id: "other" })],
		["another Team", (answer) => ({ ...answer, team_id: "team-other" })],
		["another Team name", (answer) => ({ ...answer, team_name: "Other" })],
		["another group", (answer) => ({ ...answer, group_id: "other" })],
		["another person added", (answer) => ({ ...answer, added_identity_ids: ["someone"] })],
		[
			"one person added twice",
			({ identity_id: id, ...answer }) => ({
				...answer,
				identity_id: id,
				added_identity_ids: [id, id],
			}),
		],
		["a hidden character in the device name", named({ name: "Lap\u202etop" })],
		["a device without a name", named({ name: "" })],
		["a device key in another form", named({ short_key: "SHA256:matches" })],
		["a device key without its gap", named({ short_key: "SHA256:0123456789abcdef" })],
		["an unknown kind of person", (answer) => ({ ...answer, person: "other" })],
		["another version", (answer) => ({ ...answer, version: 2 })],
		["no Projects", (answer) => ({ ...answer, projects: [] })],
		["an approval of a known person", (answer) => ({ ...answer, approval: SAVED })],
	];
	it.each(FOREIGN)("refuses a review of %s", (_, change) =>
		withPerson("known", async ({ edits, review }) => {
			edits.change = change;
			await expect(review()).rejects.toMatchObject({
				code: "coordinator_response_invalid",
				mayHaveApplied: false,
			});
		}),
	);

	const addsNobody = (answer: Answer) => ({ ...answer, added_identity_ids: [] });

	it("shows a known person who is already on the Team", () =>
		withPerson("known", async ({ edits, review }) => {
			edits.change = addsNobody;
			expect((await review()).addedIdentityIds).toEqual([]);
		}));

	it("refuses a first-time person whom the review doesn't add", () =>
		withPerson("first_time", async ({ edits, review }) => {
			edits.change = addsNobody;
			await expect(review()).rejects.toMatchObject({ code: "coordinator_response_invalid" });
		}));

	it("says that an approval may be saved when its answer can't be read", () =>
		withPerson("first_time", async ({ edits, review, approve, waiting }) => {
			const shown = await review();
			edits.change = (answer) => ({ ...answer, result: "done" });
			await expect(approve(shown)).rejects.toMatchObject({
				code: "coordinator_response_invalid",
				mayHaveApplied: true,
			});
			edits.change = undefined;
			expect(await approve(shown)).toMatchObject({ result: "waiting_for_sign_in" });
			expect(await waiting()).toHaveLength(1);
		}));

	it.each(["printable-secret", "toString", 7])("drops a text that isn't its own: %j", (message) =>
		withPerson("known", async ({ edits, review, approve }) => {
			const shown = await review();
			edits.change = (answer) => ({ ...answer, message });
			const error = await approve(shown, false).catch((thrown: unknown) => thrown);
			expect(error).toMatchObject({ code: "upgrade_confirmation_required", guidance: undefined });
			expect(JSON.stringify(error)).not.toContain(String(message));
		}),
	);

	it.each(Object.entries(FIRST_TIME_SPACE_REFUSAL_MESSAGES))(
		"passes on the Space refusal %s with what the admin can do",
		(reason, message) =>
			withPerson("known", async ({ edits, review, approve }) => {
				const shown = await review();
				edits.change = () => ({ error: reason, message });
				const error = await approve(shown, false).catch((thrown: unknown) => thrown);
				expect(error).toMatchObject({ code: reason, guidance: message });
			}),
	);

	it.each(Object.entries(SPACE_INVITATION_REFUSAL_MESSAGES))(
		"passes on the text for a Space invitation's refusal %s",
		(reason, message) =>
			withPerson("known", async ({ edits, review, approve }) => {
				const shown = await review();
				edits.change = () => ({ error: reason, message });
				const error = await approve(shown, false).catch((thrown: unknown) => thrown);
				expect(error).toMatchObject({ code: reason, guidance: message });
			}),
	);

	it.each(["audience_invalid", "space_not_found"])("passes on the Space reason %s", (reason) =>
		withPerson("known", async ({ edits, review, approve }) => {
			const shown = await review();
			edits.change = () => ({ error: reason });
			const error = await approve(shown, false).catch((thrown: unknown) => thrown);
			expect(error).toMatchObject({ code: reason });
		}),
	);

	it("passes on neither the reason nor the text of an unknown refusal", () =>
		withPerson("known", async ({ edits, review, approve }) => {
			const shown = await review();
			edits.change = () => ({ error: "other_reason", message: "Other text" });
			const error = await approve(shown, false).catch((thrown: unknown) => thrown);
			expect(error).toMatchObject({ code: "coordinator_unavailable", guidance: undefined });
			expect(String(error)).not.toMatch(/other/iu);
		}));
});

it("calls a coordinator without these requests unavailable", () =>
	withPerson("known", async ({ review }) => {
		vi.stubGlobal("fetch", async () => new Response("404 Not Found", { status: 404 }));
		await expect(review()).rejects.toMatchObject({ status: 404, code: "coordinator_unavailable" });
	}));

const SPACE_ID = "space-active";
const CLAIMANT = "device-claimant";
const SPACE_PREPARE = {
	known: (setup: Setup, before?: (setup: Setup) => Promise<unknown>) =>
		prepareKnown(setup, before, { kind: "space", id: SPACE_ID }),
	first_time: claimedSpace,
};

/** As `waitingPerson`, for a Space invitation. */
async function waitingForSpace(
	setup: Setup,
	kind: Person,
	before?: (setup: Setup) => Promise<unknown>,
) {
	const context = await SPACE_PREPARE[kind](setup, before);
	const { target, edits } = await asking(setup);
	const space: InvitedSpaceTarget = {
		groupId: "adopted",
		invitationId: context.id,
		spaceId: SPACE_ID,
		spaceName: "Field notes",
	};
	const review = (returning?: readonly string[]) =>
		coordinatorReviewInvitedSpaceAction(target, { ...space, ...(returning && { returning }) });
	const approve = ({ digest, approval, returning }: InvitedSpaceReviewView) =>
		coordinatorApproveInvitedSpaceAction(target, {
			...space,
			returning: returning.map(({ deviceId }) => deviceId),
			digest,
			replaces: approval?.approvalId ?? null,
			adminDevicesUpgraded: true,
		});
	return { space, edits, review, approve };
}

const withSpace = (
	kind: Person,
	check: (waiting: Awaited<ReturnType<typeof waitingForSpace>>) => Promise<void>,
) => withSqliteCoordinator(async (setup) => check(await waitingForSpace(setup, kind)));

describe("a Space invitation", () => {
	it("reviews and adds a known person", () =>
		withSpace("known", async ({ space, review, approve }) => {
			const shown = await review();
			expect(shown).toMatchObject({
				invitationId: space.invitationId,
				person: "known",
				spaceName: "Field notes",
				email: expect.stringContaining("@"),
				returning: [],
				devices: expect.arrayContaining([
					{ deviceId: "device-claimant", name: null, access: "gains" },
				]),
			});
			expect(await approve(shown)).toMatchObject({ result: "added" });
		}));

	it("approves a first-time person, who then waits", () =>
		withSpace("first_time", async ({ review, approve }) => {
			const shown = await review();
			expect(shown).toMatchObject({ person: "first_time", approval: null });
			expect(await approve(shown)).toMatchObject({ result: "waiting_for_sign_in" });
			expect((await review()).approval).toMatchObject({ needsApprovalAgain: false });
		}));

	const scope = (change: Answer) => (answer: Answer) => ({
		...answer,
		scopes: [{ ...(answer.scopes as Answer[])[0], ...change }],
	});
	const twice = (gains: string[]) => (answer: Answer) => {
		const [row] = answer.devices as Answer[];
		return { ...scope({ gains })(answer), devices: [row, row] };
	};
	const FOREIGN: readonly [string, (answer: Answer) => Answer][] = [
		["another invitation", (answer) => ({ ...answer, invitation_id: "other" })],
		["another Space", (answer) => ({ ...answer, space_id: "other" })],
		["another Space name", (answer) => ({ ...answer, space_name: "Other" })],
		["another group", (answer) => ({ ...answer, group_id: "other" })],
		["the list of another Space", scope({ scope_id: "other" })],
		["a device losing access", scope({ loses: ["device-other"] })],
		["someone else getting access", scope({ gains: ["device-claimant", "device-x"] })],
		["a gaining device left out", scope({ gains: [] })],
		["one device shown twice in place of another", twice(["device-claimant", "device-hidden"])],
		["one device listed twice", twice(["device-claimant", "device-claimant"])],
		[
			"an unknown kind of access",
			(answer) => ({
				...answer,
				devices: [{ device_id: "device-claimant", name: null, access: "other" }],
			}),
		],
		["no Projects", (answer) => ({ ...answer, projects: [] })],
		["an approval of a known person", (answer) => ({ ...answer, approval: {} })],
	];
	it.each(FOREIGN)("refuses a review of %s", (_, change) =>
		withSpace("known", async ({ edits, review }) => {
			edits.change = change;
			await expect(review()).rejects.toMatchObject({ code: "coordinator_response_invalid" });
		}),
	);

	it("brings back the claiming device that lost the Space earlier", () =>
		withSqliteCoordinator(async (setup) => {
			const { review, approve } = await waitingForSpace(setup, "known", lostEarlier(CLAIMANT));
			const shown = await review();
			expect(shown.returning).toMatchObject([{ deviceId: CLAIMANT, endedAt: expect.any(String) }]);
			const without = await review([]);
			expect(without.returning).toEqual([]);
			expect(without.canReturn).toMatchObject([{ deviceId: CLAIMANT }]);
			expect(await approve(shown)).toMatchObject({ result: "added" });
		}));

	it("refuses an answer that doesn't return the devices that were picked", () =>
		withSqliteCoordinator(async (setup) => {
			const { edits, review } = await waitingForSpace(setup, "known", lostEarlier(CLAIMANT));
			edits.change = scope({ returning: [] });
			await expect(review([CLAIMANT])).rejects.toMatchObject({
				code: "coordinator_response_invalid",
			});
		}));
});
