import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AdminWork, type AdminWorkProgress, createAdminWork } from "./admin-work.js";
import {
	type AdoptedCoordinator,
	addTeam,
	adoptedCoordinator,
	limiterWithClock,
	storeRoster,
} from "./adopted-coordinator-test-fixture.js";
import { RemoteCoordinatorRequestError } from "./coordinator-actions.js";
import { reviewSpaceAccess, saveSpaceAccess } from "./space-access-edit.js";
import type { SpaceAccessChange } from "./space-access-entries.js";
import { reviewTeamDeviceChoices, saveTeamDeviceChoices } from "./team-device-choices.js";
import {
	commitTeamMemberRemoval,
	previewTeamMemberRemoval,
	type TeamMemberRemovalContext,
} from "./team-member-removal-review.js";
import { teamWithAda } from "./team-with-ada-test-fixture.js";
import { initTestSchema } from "./test-utils.js";

const GROUP = "group-a";
const TEAM = { groupId: GROUP, teamId: "team-a" };
const SPACE = "space-01";
const SPACES = [SPACE, "space-02", "space-03"];
const TWENTY = Array.from({ length: 20 }, (_, at) => `space-${String(at + 1).padStart(2, "0")}`);
const CONFIRMED = { adminDevicesUpgraded: true };

let directory: string;
let db: InstanceType<typeof Database>;
let coordinator: AdoptedCoordinator;
let clock: ReturnType<typeof limiterWithClock>;

/** Spaces with the entries of `laptop` and `other`, and the coordinator's real limits. */
async function seed(spaces: readonly string[]) {
	directory = mkdtempSync(join(tmpdir(), "codemem-admin-work-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	db = new Database(":memory:");
	initTestSchema(db);
	clock = limiterWithClock();
	coordinator = await adoptedCoordinator({
		directory,
		groupId: GROUP,
		deviceIds: ["laptop", "phone", "other"],
		spaces: Object.fromEntries(spaces.map((scopeId) => [scopeId, ["laptop", "other"]])),
		limiter: clock.limiter,
	});
}

afterEach(() => {
	db.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const spaceContext = (work?: AdminWork) => ({ target: { ...coordinator.target, work }, db });
const waiting = () => createAdminWork({ sleep: clock.pass });
const addPhone = (scopeId = SPACE): SpaceAccessChange => ({
	groupId: GROUP,
	scopeId,
	addDeviceIds: ["phone"],
	removeDeviceIds: [],
});
const isSave = (url: string, init: RequestInit) =>
	init.method === "POST" && /\/(audience|roster)\/reviewed-projects$/u.test(url);
const savesSent = () => coordinator.fetch.mock.calls.filter(([url, init]) => isSave(url, init));

/** Answers the first save this way, and sends every other request on. */
function answerFirstSave(answer: () => Promise<Response>) {
	const send = coordinator.fetch.getMockImplementation();
	let isFirst = true;
	coordinator.fetch.mockImplementation(async (url, init) => {
		if (!isFirst || !isSave(url, init)) return (await send?.(url, init)) as Response;
		isFirst = false;
		return answer();
	});
}
const limited = async () =>
	Response.json({ error: "rate_limited", retry_after_s: 2 }, { status: 429 });

function removal(work?: AdminWork): { teamId: string; context: TeamMemberRemovalContext } {
	const { remoteUrl, adminSecret, device } = coordinator.target;
	const { deviceId, ...signer } = device;
	coordinator.db.exec("UPDATE enrolled_devices SET identity_id = 'bob' WHERE device_id = 'other'");
	return {
		teamId: teamWithAda(db, { coordinatorId: remoteUrl, groupId: GROUP }),
		context: {
			coordinator: { remoteUrl, adminSecret, groupIds: [GROUP], work },
			localIdentityId: "me",
			localDeviceId: deviceId,
			signer,
		},
	};
}

/** Previews the removal of Ada, and removes her with every entry of her devices. */
async function removeAda(work?: AdminWork, beforeCommit = () => {}) {
	const { teamId, context } = removal(work);
	const ada = { teamId, identityId: "ada" };
	const preview = await previewTeamMemberRemoval(db, ada, context);
	if (preview.state !== "ready") return preview;
	beforeCommit();
	const ownEntryDecisions = (preview.ownEntries?.spaces ?? []).flatMap(({ scopeId, devices }) =>
		devices.map(({ deviceId }) => ({ scopeId, deviceId, decision: "take_out" as const })),
	);
	const { expectedDigest } = preview;
	return commitTeamMemberRemoval(
		db,
		{ ...ada, expectedDigest, revokeInvitationIds: [], ownEntryDecisions },
		context,
	);
}

describe("changing many Spaces within the coordinator's request limit", () => {
	beforeEach(() => seed(TWENTY));

	it("removes a person with entries in 20 Spaces, and counts the Spaces", async () => {
		const seen: AdminWorkProgress[] = [];
		const work = createAdminWork({ sleep: clock.pass, onProgress: (now) => seen.push(now) });

		expect(await removeAda(work)).toMatchObject({
			state: "removed",
			ownEntries: { complete: true, remaining: [] },
		});

		for (const scopeId of TWENTY) expect(coordinator.membersOf(scopeId)).toEqual(["other"]);
		expect(clock.waitedMs()).toBeGreaterThan(60_000);
		expect(seen.filter(({ isWaiting }) => isWaiting)).toContainEqual(
			expect.objectContaining({ step: "removing", done: expect.any(Number), total: 20 }),
		);
		expect(work.progress()).toMatchObject({ step: "removing", done: 20, isWaiting: false });
	});

	it("shares 15 Spaces with a Team, one after the other", async () => {
		addTeam(coordinator, { ...TEAM, deviceId: "phone", scopeIds: [] });
		await storeRoster(coordinator, TEAM, { people: ["phone-person"] });
		const spaces = TWENTY.slice(0, 15);

		for (const scopeId of spaces) {
			const context = spaceContext(waiting());
			const change = { ...addPhone(scopeId), addDeviceIds: [], addTeamIds: [TEAM.teamId] };
			const review = await reviewSpaceAccess(context, [change]);
			expect(await saveSpaceAccess(context, review, CONFIRMED)).toMatchObject([{ state: "saved" }]);
		}

		for (const scopeId of spaces) expect(coordinator.membersOf(scopeId)).toContain("phone");
	});

	it("doesn't wait in the service's own checks", async () => {
		const reviews = TWENTY.concat(TWENTY).map((scopeId) => addPhone(scopeId));

		await expect(reviewSpaceAccess(spaceContext(), reviews)).rejects.toMatchObject({
			code: "rate_limited",
		});
		expect(clock.waitedMs()).toBe(0);
	});

	it("gives up after 75 seconds, says why, and doesn't wait again", async () => {
		clock.limiter.check = () => ({ allowed: false, retryAfterS: 2 });
		const work = waiting();

		expect(await removeAda(work)).toEqual({ state: "rejected", error: "rate_limited" });
		expect(clock.waitedMs()).toBe(75_000);

		await expect(reviewSpaceAccess(spaceContext(work), [addPhone()])).rejects.toMatchObject({
			code: "rate_limited",
		});
		expect(clock.waitedMs()).toBe(75_000);
	});

	describe("when it asks whether the group is adopted", () => {
		const isGroupState = (url: string) => url.endsWith(`/groups/${GROUP}/scopes`);
		/** Refuses that question this many times for the limit. */
		function limitGroupState(times: number) {
			const send = coordinator.fetch.getMockImplementation();
			let left = times;
			coordinator.fetch.mockImplementation(async (url, init) => {
				if (!isGroupState(url) || left === 0) return (await send?.(url, init)) as Response;
				left -= 1;
				return limited();
			});
		}

		it("waits, and then finds the direct access of the person's devices", async () => {
			limitGroupState(1);
			expect(await removeAda(waiting())).toMatchObject({
				state: "removed",
				ownEntries: { complete: true },
			});
			expect(coordinator.membersOf(SPACE)).toEqual(["other"]);
		});

		it("names the limit when it gives up", async () => {
			limitGroupState(Number.POSITIVE_INFINITY);
			expect(await removeAda(waiting())).toEqual({ state: "rejected", error: "rate_limited" });
		});
	});

	it("doesn't wait to read the Team again after a save", async () => {
		addTeam(coordinator, { ...TEAM, deviceId: "phone", scopeIds: [] });
		await storeRoster(coordinator, TEAM, { people: ["phone-person"] });
		const context = spaceContext(waiting());
		const change = { ...addPhone(), addDeviceIds: [], addTeamIds: [TEAM.teamId] };
		const review = await reviewSpaceAccess(context, [change]);
		clock.limiter.check = () => ({
			allowed: !coordinator.membersOf(SPACE).includes("phone"),
			retryAfterS: 2,
		});

		expect(await saveSpaceAccess(context, review, CONFIRMED)).toMatchObject([{ state: "saved" }]);
		expect(clock.waitedMs()).toBe(0);
	});

	it("gives up once when a read before a save meets the limit", async () => {
		addTeam(coordinator, { ...TEAM, deviceId: "phone", scopeIds: [] });
		await storeRoster(coordinator, TEAM, { people: ["phone-person"] });
		const context = spaceContext(waiting());
		const change = { ...addPhone(), addDeviceIds: [], addTeamIds: [TEAM.teamId] };
		const review = await reviewSpaceAccess(context, [change]);
		clock.limiter.check = () => ({ allowed: false, retryAfterS: 2 });
		coordinator.fetch.mockClear();

		expect(await saveSpaceAccess(context, review, CONFIRMED)).toMatchObject([
			{ state: "not_saved", error: { code: "rate_limited" } },
		]);
		expect(clock.waitedMs()).toBe(75_000);
		expect(savesSent()).toHaveLength(0);
	});
});

describe("sending a save again", () => {
	beforeEach(() => seed(SPACES));

	/** Reviews the change, and saves it after the coordinator refused the first save for its limit. */
	async function saveAfterWait(duringWait: () => unknown) {
		const work = createAdminWork({ sleep: async () => void (await duringWait()) });
		const review = await reviewSpaceAccess(spaceContext(work), [addPhone()]);
		answerFirstSave(limited);
		return saveSpaceAccess(spaceContext(work), review, CONFIRMED);
	}

	it("saves what the admin reviewed when nothing changed", async () => {
		expect(await saveAfterWait(() => {})).toEqual([{ scopeId: SPACE, state: "saved" }]);
		expect(coordinator.membersOf(SPACE)).toContain("phone");
		expect(savesSent()).toHaveLength(2);
	});

	it("is refused when somebody changed the Space during the wait", async () => {
		const other = { ...addPhone(), addDeviceIds: [], removeDeviceIds: ["laptop"] };
		const outcome = await saveAfterWait(async () => {
			const review = await reviewSpaceAccess(spaceContext(), [other]);
			await saveSpaceAccess(spaceContext(), review, CONFIRMED);
		});

		expect(outcome).toMatchObject([
			{ state: "not_saved", error: { code: "audience_revision_conflict" } },
		]);
		expect(coordinator.membersOf(SPACE)).toEqual(["other"]);
	});

	it("isn't sent when this device has refused the device during the wait", async () => {
		const refuse = db.prepare(
			`INSERT INTO recipient_policy_deny_overlays(canonical_project_identity, scope_id,
			 device_id, generation, reason_code, created_at, updated_at)
			 VALUES ('project', ?, 'phone', 1, 'removed', 'then', 'then')`,
		);

		expect(await saveAfterWait(() => refuse.run(SPACE))).toMatchObject([
			{ state: "not_saved", error: { code: "device_refused_here" } },
		]);
		expect(savesSent()).toHaveLength(1);
	});

	it.each([
		["got no answer", () => Promise.reject(new TypeError("fetch failed"))],
		[
			"was refused by something other than the coordinator",
			async () => new Response("Too many requests", { status: 429 }),
		],
	])("never happens when the save %s", async (_name, answer) => {
		const context = spaceContext(waiting());
		const review = await reviewSpaceAccess(context, [addPhone()]);
		answerFirstSave(answer);

		expect(await saveSpaceAccess(context, review, CONFIRMED)).toMatchObject([{ state: "unknown" }]);
		expect(savesSent()).toHaveLength(1);
		expect(coordinator.membersOf(SPACE)).not.toContain("phone");
	});

	it("checks a Team's change again first", async () => {
		addTeam(coordinator, { ...TEAM, deviceId: "phone", scopeIds: [SPACE] });
		await storeRoster(coordinator, TEAM, { people: ["phone-person"] });
		const context = spaceContext(waiting());
		const review = await reviewTeamDeviceChoices(context, TEAM, [
			{ deviceId: "phone", decision: "excluded" },
		]);
		answerFirstSave(limited);
		coordinator.fetch.mockClear();
		const checkAgain = vi
			.fn(async () => {})
			.mockResolvedValueOnce(undefined)
			.mockRejectedValueOnce(new Error("changed"));

		await expect(
			saveTeamDeviceChoices(context, review, { ...CONFIRMED, checkAgain }),
		).rejects.toThrow("changed");
		expect(savesSent()).toHaveLength(1);
	});

	it("leaves a device that got another owner during the wait, and says so", async () => {
		const newOwner = coordinator.db.prepare(
			"UPDATE enrolled_devices SET identity_id = 'carol' WHERE device_id = 'laptop'",
		);
		clock.limiter.check = () => ({ allowed: true, retryAfterS: 0 });
		const work = createAdminWork({ sleep: async () => void newOwner.run() });

		const result = await removeAda(work, () => answerFirstSave(limited));

		expect(result).toMatchObject({
			state: "incomplete",
			ownEntries: {
				remaining: expect.arrayContaining([
					{ scopeId: SPACE, deviceId: "laptop", problem: "device_owner_changed" },
				]),
			},
		});
		expect(coordinator.membersOf(SPACE)).toContain("laptop");
	});

	it("doesn't record a person's removal when their devices changed here during the wait", async () => {
		const isRecord = (url: string) => url.endsWith("/v1/admin/team-member-removals");
		const work = createAdminWork({
			sleep: async () => void db.prepare("UPDATE identity_devices SET status = 'inactive'").run(),
		});
		const send = coordinator.fetch.getMockImplementation();
		clock.limiter.check = () => ({ allowed: true, retryAfterS: 0 });
		coordinator.fetch.mockImplementation(async (url, init) =>
			isRecord(url) ? limited() : ((await send?.(url, init)) as Response),
		);

		expect(await removeAda(work)).toEqual({ state: "rejected", error: "removal_preview_stale" });
		expect(coordinator.fetch.mock.calls.filter(([url]) => isRecord(url))).toHaveLength(1);
	});

	it("doesn't record a removal again without a digest, as the group can be adopted since", async () => {
		const { teamId, context } = removal(waiting());
		const recordRemoval = vi.fn(async () => {
			throw new RemoteCoordinatorRequestError(429, "rate_limited");
		});
		const open = {
			...context,
			actions: { readGroupAccess: async () => "open" as const, recordRemoval },
		};
		const ada = { teamId, identityId: "ada" };
		const preview = await previewTeamMemberRemoval(db, ada, open);
		if (preview.state !== "ready") throw new Error(preview.error);
		const { expectedDigest } = preview;

		expect(
			await commitTeamMemberRemoval(db, { ...ada, expectedDigest, revokeInvitationIds: [] }, open),
		).toEqual({ state: "rejected", error: "rate_limited" });
		expect(recordRemoval).toHaveBeenCalledOnce();
	});
});

describe("stopping during a wait", () => {
	beforeEach(() => seed(SPACES));

	it("sends nothing afterwards", async () => {
		const stop = new AbortController();
		let sentBefore = 0;
		const work = createAdminWork({
			signal: stop.signal,
			sleep: async () => {
				sentBefore = coordinator.fetch.mock.calls.length;
				stop.abort();
			},
		});
		clock.limiter.check = () => {
			const { step, done } = work.progress();
			return { allowed: step !== "removing" || done === 0, retryAfterS: 2 };
		};

		const result = await removeAda(work);

		expect(result).toMatchObject({ state: "incomplete", ownEntries: { checked: false } });
		expect(sentBefore).toBeGreaterThan(0);
		expect(coordinator.fetch.mock.calls).toHaveLength(sentBefore);
		expect(coordinator.membersOf(SPACES.at(-1) ?? "")).toContain("laptop");
	});

	it("also stops after the wait has ended", async () => {
		const stop = new AbortController();
		const work = createAdminWork({ signal: stop.signal, sleep: clock.pass });
		const context = spaceContext(work);
		clock.limiter.check = vi
			.fn(() => ({ allowed: true, retryAfterS: 0 }))
			.mockReturnValueOnce({ allowed: false, retryAfterS: 2 });
		const review = await reviewSpaceAccess(context, [addPhone()]);
		stop.abort();
		coordinator.fetch.mockClear();

		expect(await saveSpaceAccess(context, review, CONFIRMED)).toMatchObject([
			{ state: "not_saved" },
		]);
		expect(coordinator.fetch).not.toHaveBeenCalled();
	});

	it("has revoked the invitations before it removes any access", async () => {
		const { teamId, context } = removal();
		const invitation = { inviteId: "invite-1", createdAt: "then", expiresAt: "later" };
		let accessThen: readonly string[] = [];
		const actions = {
			listPendingInvitations: async () => [invitation],
			revokeInvitation: async () => {
				accessThen = coordinator.membersOf(SPACE);
				return "revoked" as const;
			},
		} as unknown as TeamMemberRemovalContext["actions"];
		const ada = { teamId, identityId: "ada" };
		const preview = await previewTeamMemberRemoval(db, ada, { ...context, actions });
		if (preview.state !== "ready") throw new Error(preview.error);
		const ownEntryDecisions = SPACES.map((scopeId) => ({
			...{ scopeId, deviceId: "laptop", decision: "take_out" as const },
		}));
		const { expectedDigest } = preview;
		const input = { ...ada, expectedDigest, ownEntryDecisions, revokeInvitationIds: ["invite-1"] };

		await commitTeamMemberRemoval(db, input, { ...context, actions });

		expect(accessThen).toContain("laptop");
		expect(coordinator.membersOf(SPACE)).toEqual(["other"]);
	});

	it("ends the wait at once", async () => {
		const stop = new AbortController();
		const work = createAdminWork({ signal: stop.signal });
		const refused = coordinator.fetch;
		clock.limiter.check = () => ({ allowed: false, retryAfterS: 2 });
		const review = reviewSpaceAccess(spaceContext(work), [addPhone()]);
		await vi.waitFor(() => expect(work.progress().isWaiting).toBe(true));

		const stoppedAt = Date.now();
		stop.abort();

		await expect(review).rejects.toThrow("admin_work_stopped");
		// The first wait alone takes two seconds.
		expect(Date.now() - stoppedAt).toBeLessThan(1_000);
		expect(refused).toHaveBeenCalledOnce();
	});

	it("doesn't call it waiting while the request that it sends again is under way", async () => {
		const review = await reviewSpaceAccess(spaceContext(), [addPhone()]);
		const work = waiting();
		answerFirstSave(limited);
		const during: boolean[] = [];
		const send = coordinator.fetch.getMockImplementation() as typeof coordinator.fetch;
		coordinator.fetch.mockImplementation(async (url, init) => {
			if (isSave(url, init)) during.push(work.progress().isWaiting);
			return send(url, init);
		});

		await saveSpaceAccess(spaceContext(work), review, CONFIRMED);

		expect(during).toEqual([false, false]);
	});

	it("finishes a change that doesn't have to wait", async () => {
		const stop = new AbortController();
		const context = spaceContext(createAdminWork({ signal: stop.signal }));
		const review = await reviewSpaceAccess(context, [addPhone()]);
		stop.abort();

		expect(await saveSpaceAccess(context, review, CONFIRMED)).toMatchObject([{ state: "saved" }]);
	});
});
