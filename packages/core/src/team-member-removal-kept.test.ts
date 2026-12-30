import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	adoptedCoordinator,
	giveOwner,
	storeRoster,
} from "./adopted-coordinator-test-fixture.js";
import { checkAdoptedRefusedAccess } from "./adopted-refused-access.js";
import { coordinatorReadSpaceAudienceAction } from "./coordinator-access-edit-client.js";
import { rememberAdoptedCoordinatorGroup } from "./coordinator-adopted-groups.js";
import { coordinatorRecordTeamMemberRemovalAction } from "./coordinator-team-member-removal-admin-client.js";
import { connect, type Database } from "./db.js";
import { reviewSpaceAccess, saveSpaceAccess } from "./space-access-edit.js";
import {
	commitTeamMemberRemoval,
	previewTeamMemberRemoval,
	type TeamMemberRemovalContext,
	type TeamMemberRemovalPreview,
} from "./team-member-removal-review.js";
import { teamWithAda } from "./team-with-ada-test-fixture.js";

const GROUP = "group-a";
const OTHER_TEAM = "team-of-another-admin";
let directory: string;
let coordinator: AdoptedCoordinator;
let context: TeamMemberRemovalContext;
let team: string;
/** The devices of two admins. Only the first one removes people. */
let admins: [Database, Database];

/** Only Ada's laptop has its own entry in the Space `family`. */
beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-kept-access-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	coordinator = await adoptedCoordinator({
		directory,
		groupId: GROUP,
		deviceIds: ["laptop", "other", "phone"],
		spaces: { family: ["laptop", "other"] },
	});
	giveOwner(coordinator, "laptop", "ada");
	giveOwner(coordinator, "other", "bob");
	const { remoteUrl, adminSecret, device } = coordinator.target;
	const { deviceId, ...signer } = device;
	vi.stubEnv("CODEMEM_KEYS_DIR", device.keysDir);
	const first = connect(device.dbPath);
	team = teamWithAda(first, { coordinatorId: remoteUrl, groupId: GROUP });
	rememberAdoptedCoordinatorGroup(first, { coordinatorUrl: remoteUrl, groupId: GROUP });
	const copy = join(directory, "second.sqlite");
	first.prepare("VACUUM INTO ?").run(copy);
	admins = [first, connect(copy)];
	context = {
		coordinator: { remoteUrl, adminSecret, groupIds: [GROUP] },
		localIdentityId: "me",
		localDeviceId: deviceId,
		signer,
	};
	await pause();
});

afterEach(() => {
	for (const db of admins) db.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

/** A removal counts from the next millisecond on. */
const pause = () => new Promise((resolve) => setTimeout(resolve, 2));

/** What each admin device lists. */
async function listed() {
	const { remoteUrl: syncCoordinatorUrl, adminSecret } = coordinator.target;
	const config = { syncCoordinatorUrl, syncCoordinatorAdminSecret: adminSecret };
	const lists = [];
	for (const db of admins) {
		const { entries, uncheckedGroups } = await checkAdoptedRefusedAccess(db, config);
		expect(uncheckedGroups).toEqual([]);
		lists.push(
			entries.map(({ deviceId, scopeId, reason }) => [deviceId, scopeId, reason].join(" ")),
		);
	}
	return lists;
}
const LEFT = "laptop family person_removed";
const HIDDEN = [[], []];
const NAMED = [[LEFT], [LEFT]];

async function review(): Promise<TeamMemberRemovalPreview> {
	const preview = await previewTeamMemberRemoval(
		admins[0],
		{ teamId: team, identityId: "ada" },
		context,
	);
	if (preview.state !== "ready") throw new Error(`The preview was refused: ${preview.error}`);
	return preview;
}

function commit(preview: TeamMemberRemovalPreview, decision: "keep" | "take_out" = "keep") {
	const spaces = preview.ownEntries?.spaces ?? [];
	return commitTeamMemberRemoval(
		admins[0],
		{
			teamId: team,
			identityId: "ada",
			expectedDigest: preview.expectedDigest,
			revokeInvitationIds: [],
			ownEntryDecisions: spaces.flatMap(({ scopeId, devices }) =>
				devices.map(({ deviceId }) => ({ scopeId, deviceId, decision })),
			),
			keepReview: preview.keepReview,
		},
		context,
	);
}
const removeAndKeep = async () => commit(await review());

/** Another admin removes Ada from a Team that this device doesn't know. */
async function removeFromOtherTeam() {
	await pause();
	const { target } = coordinator;
	const removal = { groupId: GROUP, teamId: OTHER_TEAM, identityId: "ada" };
	await coordinatorRecordTeamMemberRemovalAction(target, removal);
}

async function edit(change: { addDeviceIds?: string[]; removeDeviceIds?: string[] }) {
	const space = { target: coordinator.target, db: admins[0] };
	const wanted = { groupId: GROUP, scopeId: "family", addDeviceIds: [], removeDeviceIds: [] };
	const reviewed = await reviewSpaceAccess(space, [{ ...wanted, ...change }]);
	const [outcome] = await saveSpaceAccess(space, reviewed, { adminDevicesUpgraded: true });
	expect(outcome?.state).toBe("saved");
}

/** Changes how the coordinator answers requests about kept entries. */
function answerKeptAccess(
	method: "GET" | "POST",
	answer: (send: () => Promise<Response>) => Promise<Response>,
) {
	const send = coordinator.fetch.getMockImplementation();
	if (!send) throw new Error("The coordinator doesn't answer.");
	coordinator.fetch.mockImplementation(async (url, init) =>
		url.endsWith("/kept-access") && init.method === method
			? answer(() => send(url, init))
			: send(url, init),
	);
	return () => coordinator.fetch.mockImplementation(send);
}

interface ReviewText {
	readonly removal: number;
	readonly entries: unknown[];
}

const NOT_FOUND = async () => new Response("404 Not Found", { status: 404 });
const fail = async (): Promise<Response> => {
	throw new TypeError("fetch failed");
};
const rewrite =
	(change: (body: Record<string, unknown>) => object) =>
	async (send: () => Promise<Response>): Promise<Response> =>
		Response.json(change((await (await send()).json()) as Record<string, unknown>));
type Row = Record<string, unknown>;
const eachEntry = (change: (row: Row) => unknown) =>
	rewrite((body) => ({ ...body, entries: (body.entries as Row[]).map(change) }));

describe("a kept entry", () => {
	it("isn't listed on any admin device, and the device keeps its access", async () => {
		expect(await removeAndKeep()).toMatchObject({
			state: "removed",
			ownEntries: { complete: true, kept: [{ scopeId: "family", deviceId: "laptop" }] },
			stillListed: [],
		});

		expect(await listed()).toEqual(HIDDEN);
		expect(coordinator.membersOf("family")).toEqual(["laptop", "other"]);
	});

	it("is listed again after a removal from another Team, until an admin keeps it again", async () => {
		await removeAndKeep();
		await removeFromOtherTeam();
		expect(await listed()).toEqual(NAMED);

		expect(await removeAndKeep()).toMatchObject({ state: "removed", stillListed: [] });
		expect(await listed()).toEqual(HIDDEN);
	});

	it("is listed when another removal landed between the review and this one", async () => {
		const preview = await review();
		await removeFromOtherTeam();

		expect(await commit(preview)).toMatchObject({
			state: "removed",
			stillListed: [{ scopeId: "family", deviceId: "laptop" }],
		});
		expect(await listed()).toEqual(NAMED);
	});

	it("can still be taken out, which deletes the row", async () => {
		await removeAndKeep();
		expect((await review()).ownEntries?.spaces).toMatchObject([{ scopeId: "family" }]);

		await edit({ removeDeviceIds: ["laptop"] });

		expect(coordinator.membersOf("family")).toEqual(["other"]);
		const rows = coordinator.db.prepare("SELECT count(*) FROM coordinator_kept_access");
		expect(rows.pluck().get()).toBe(0);
	});

	it("is ended by a later removal in which the admin takes it out", async () => {
		await removeAndKeep();
		expect(await commit(await review(), "take_out")).toMatchObject({
			state: "removed",
			stillListed: [],
		});
		expect(coordinator.membersOf("family")).toEqual(["other"]);
		expect(await listed()).toEqual(HIDDEN);
	});

	it("isn't called listed when the removal itself ended the access", async () => {
		const { db } = coordinator;
		const shared = { groupId: GROUP, teamId: team };
		db.prepare("INSERT INTO coordinator_team_group_bindings VALUES (?, ?, 'then', 'admin')").run(
			team,
			GROUP,
		);
		await storeRoster(coordinator, shared, {
			deviceMode: "reviewed_allowlist",
			people: ["ada", "bob"],
			choices: { laptop: "included" },
		});
		db.prepare(
			"INSERT INTO coordinator_space_audience_entries VALUES ('family', 'team', ?, NULL, NULL)",
		).run(team);
		db.exec(
			"UPDATE coordinator_team_device_choices SET decision = 'excluded' WHERE device_id = 'laptop'",
		);

		expect(await removeAndKeep()).toMatchObject({
			ownEntries: { kept: [{ scopeId: "family", deviceId: "laptop" }] },
			teamAccess: { lost: [{ scopeId: "family", deviceId: "laptop" }] },
			stillListed: [],
		});
		expect(coordinator.membersOf("family")).not.toContain("laptop");
	});
});

describe("a Space where the admin keeps one device and takes out another", () => {
	/** Both devices are Ada's, and both have their own entry. */
	let isRemoving = false;
	beforeEach(() => {
		isRemoving = false;
	});
	async function keepOnlyLaptop(beforeCommit = () => {}) {
		giveOwner(coordinator, "phone", "ada");
		await edit({ addDeviceIds: ["phone"] });
		await pause();
		const { keepReview, expectedDigest } = await review();
		beforeCommit();
		return commitTeamMemberRemoval(
			admins[0],
			{
				teamId: team,
				identityId: "ada",
				expectedDigest,
				revokeInvitationIds: [],
				ownEntryDecisions: [
					{ scopeId: "family", deviceId: "laptop", decision: "keep" },
					{ scopeId: "family", deviceId: "phone", decision: "take_out" },
				],
				keepReview,
			},
			context,
		);
	}

	it("is remembered after the removal's own save of the Space", async () => {
		expect(await keepOnlyLaptop()).toMatchObject({ state: "removed", stillListed: [] });
		expect(coordinator.membersOf("family")).toEqual(["laptop", "other"]);
		expect(await listed()).toEqual(HIDDEN);
	});

	it("is listed when somebody else saved the Space before the removal did", async () => {
		const send = coordinator.fetch.getMockImplementation();
		let isSaved = false;
		coordinator.fetch.mockImplementation(async (url, init) => {
			const answer = (await send?.(url, init)) as Response;
			if (!isSaved && url.endsWith("/v1/admin/team-member-removals") && init.method === "POST") {
				isSaved = true;
				await edit({ removeDeviceIds: ["other"] });
			}
			return answer;
		});
		expect(await keepOnlyLaptop()).toMatchObject({
			state: "removed",
			stillListed: [{ scopeId: "family", deviceId: "laptop" }],
		});
		expect(isSaved).toBe(true);
		expect(coordinator.membersOf("family")).toEqual(["laptop"]);
	});

	it("is listed when another admin's identical save can't be told from the removal's own", async () => {
		const send = coordinator.fetch.getMockImplementation();
		coordinator.fetch.mockImplementation(async (url, init) => {
			const answer = (await send?.(url, init)) as Response;
			// The Space is saved, and the answer is lost.
			if (init.method === "POST" && url.endsWith("/audience/reviewed-projects") && isRemoving)
				return fail();
			return answer;
		});
		expect(
			await keepOnlyLaptop(() => {
				isRemoving = true;
			}),
		).toMatchObject({
			state: "removed",
			ownEntries: { complete: true },
			stillListed: [{ scopeId: "family", deviceId: "laptop" }],
		});
		expect(await listed()).toEqual(NAMED);
	});

	it("is listed when somebody else saved the Space since the review", async () => {
		answerKeptAccess("POST", async (send) => {
			await edit({ removeDeviceIds: ["other"] });
			return send();
		});
		expect(await keepOnlyLaptop()).toMatchObject({
			state: "removed",
			stillListed: [{ scopeId: "family", deviceId: "laptop" }],
		});
		expect(await listed()).toEqual(NAMED);
	});
});

describe("an answer that wasn't stored", () => {
	it.each<[string, "GET" | "POST", Parameters<typeof answerKeptAccess>[1]]>([
		["the coordinator has no such route", "GET", NOT_FOUND],
		["the coordinator can't be asked during the review", "GET", fail],
		["the coordinator refuses to store it", "POST", NOT_FOUND],
		["the coordinator doesn't answer", "POST", fail],
		["the answer names nothing", "POST", rewrite((body) => ({ ...body, stored: [] }))],
		["the answer can't be read", "POST", rewrite((body) => ({ ...body, stored: "all" }))],
		["the answer is about another group", "POST", rewrite((body) => ({ ...body, group_id: "b" }))],
	])("doesn't fail the removal, and is reported, when %s", async (_why, method, answer) => {
		answerKeptAccess(method, answer);
		expect(await removeAndKeep()).toMatchObject({
			state: "removed",
			ownEntries: { complete: true },
			stillListed: [{ scopeId: "family", deviceId: "laptop" }],
		});
		expect(coordinator.membersOf("family")).toEqual(["laptop", "other"]);
	});

	it.each<[string, (review: ReviewText) => object]>([
		["without its entries", (text) => ({ ...text, entries: [] })],
		["with an empty entry", (text) => ({ ...text, entries: [...text.entries, null] })],
		["with half an entry", (text) => ({ ...text, entries: [{ scope_id: "family" }] })],
		["without the number", ({ removal: _removal, ...text }) => text],
	])("is reported when the review comes back %s", async (_how, change) => {
		const preview = await review();
		const text = JSON.parse(preview.keepReview ?? "") as ReviewText;
		expect(await commit({ ...preview, keepReview: JSON.stringify(change(text)) })).toMatchObject({
			state: "removed",
			stillListed: [{ scopeId: "family", deviceId: "laptop" }],
		});
		expect(await listed()).toEqual(NAMED);
	});

	it("is reported when the review's answer didn't name an entry that gives access", async () => {
		const restore = answerKeptAccess(
			"GET",
			rewrite((body) => ({ ...body, entries: [] })),
		);
		const preview = await review();
		restore();
		expect(await commit(preview)).toMatchObject({
			state: "removed",
			stillListed: [{ scopeId: "family", deviceId: "laptop" }],
		});
		expect(await listed()).toEqual(NAMED);
	});

	it("is reported when the coordinator stops answering after the removal", async () => {
		const preview = await review();
		answerKeptAccess("POST", fail);
		answerKeptAccess("GET", fail);
		expect(await commit(preview)).toMatchObject({
			state: "removed",
			stillListed: [{ scopeId: "family", deviceId: "laptop" }],
		});
	});

	it("isn't reported for an entry that gave no access", async () => {
		coordinator.db.exec(
			"UPDATE coordinator_scope_memberships SET status = 'revoked' WHERE device_id = 'laptop'",
		);
		expect(await removeAndKeep()).toMatchObject({
			ownEntries: { kept: [{ scopeId: "family", deviceId: "laptop" }] },
			stillListed: [],
		});
		expect(await listed()).toEqual(HIDDEN);
	});

	it.each([undefined, "", "null", "[]", "{}", '{"removal":0,"entries":{}}'])(
		"is reported when the caller sends back %j",
		async (keepReview) => {
			const { keepReview: _review, ...preview } = await review();
			expect(
				await commit({ ...preview, ...(keepReview === undefined ? {} : { keepReview }) }),
			).toMatchObject({
				state: "removed",
				stillListed: [{ scopeId: "family", deviceId: "laptop" }],
			});
			expect(await listed()).toEqual(NAMED);
		},
	);

	it("asks for what was kept only for the review, so it can't hold up the removal", async () => {
		const preview = await review();
		const asked = vi.fn(fail);
		answerKeptAccess("GET", asked);
		expect(await commit(preview)).toMatchObject({ state: "removed", stillListed: [] });
		expect(asked).not.toHaveBeenCalled();
	});

	it("asks the coordinator to store nothing when nothing is kept", async () => {
		const asked = vi.fn(fail);
		answerKeptAccess("POST", asked);
		expect(await commit(await review(), "take_out")).toMatchObject({ stillListed: [] });
		expect(asked).not.toHaveBeenCalled();
	});
});

describe("the list", () => {
	it.each<[string, Parameters<typeof answerKeptAccess>[1]]>([
		["there is no such route", NOT_FOUND],
		["nobody answers", fail],
		[
			"the coordinator can't tell",
			async () => Response.json({ error: "kept_access_unavailable" }, { status: 503 }),
		],
		["the answer has no nonce", rewrite(({ request_nonce: _nonce, ...body }) => body)],
		["the answer is about another group", rewrite((body) => ({ ...body, group_id: "b" }))],
		[
			"the answer is only a part",
			async (send) => {
				const answer = await send();
				return new Response(await answer.text(), { status: 206, headers: answer.headers });
			},
		],
		["the removals are missing", rewrite(({ removals: _removals, ...body }) => body)],
		[
			"one more entry can't be read",
			rewrite((body) => ({
				...body,
				entries: [...(body.entries as unknown[]), { scope_id: "family" }],
			})),
		],
		["the entry was kept for somebody else", eachEntry((row) => ({ ...row, kept_for: "bob" }))],
		["the removal is missing", rewrite((body) => ({ ...body, removals: [] }))],
		["the entry isn't kept", eachEntry((row) => ({ ...row, kept_for: null }))],
		["another device's entry is kept", eachEntry((row) => ({ ...row, device_id: "other" }))],
		["the entry of another Space is kept", eachEntry((row) => ({ ...row, scope_id: "work" }))],
	])("names the entry when %s", async (_why, answer) => {
		await removeAndKeep();
		const restore = answerKeptAccess("GET", answer);
		expect(await listed()).toEqual(NAMED);
		restore();
		expect(await listed()).toEqual(HIDDEN);
	});

	it("names the entry when this device refuses the device for another reason", async () => {
		await removeAndKeep();
		const stamp = "2026-07-26T00:00:00.000Z";
		admins[0]
			.prepare(
				`INSERT INTO recipient_policy_deny_overlays(canonical_project_identity, scope_id, device_id,
				 generation, reason_code, created_at, updated_at)
				 VALUES ('project', 'family', 'laptop', 1, 'pending_revoke', ?, ?)`,
			)
			.run(stamp, stamp);
		const [first, second] = await listed();
		expect(first).toHaveLength(1);
		expect(first?.[0]).not.toBe(LEFT);
		expect(second).toEqual([]);
	});

	it("asks once for a group, and only when an entry was left", async () => {
		const asked = vi.fn((send: () => Promise<Response>) => send());
		answerKeptAccess("GET", asked);
		await listed();
		expect(asked).not.toHaveBeenCalled();
		await removeFromOtherTeam();
		await listed();
		expect(asked).toHaveBeenCalledTimes(admins.length);
	});
});

it("leaves the Space's entries and members as they were", async () => {
	const space = { groupId: GROUP, scopeId: "family" };
	const read = () => coordinatorReadSpaceAudienceAction(coordinator.target, space);
	const before = await read();
	await removeAndKeep();
	expect(await read()).toEqual(before);
});
