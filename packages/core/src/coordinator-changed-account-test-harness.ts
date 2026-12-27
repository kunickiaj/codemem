import { describe, expect, it } from "vitest";
import {
	type AudienceFixture,
	identity,
	setEnrollment,
	team,
} from "./coordinator-audience-derivation-test-harness.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import {
	disconnectAccount,
	linkAccount,
	relinkAccount,
} from "./coordinator-event-grants-test-fixture.js";
import {
	confirmFirst,
	linkedDevice,
	newDevice,
	personOf,
	signIn,
} from "./coordinator-event-grants-test-harness.js";
import { commitSpaceAudience } from "./coordinator-space-audience-commit.js";
import { reviewed } from "./coordinator-space-audience-commit-test-harness.js";
import { planSpaceAudience } from "./coordinator-space-audience-plan.js";
import { activeIn } from "./coordinator-team-member-removal-access-test-harness.js";
import { commitTeamRoster } from "./coordinator-team-roster-commit.js";
import {
	type RosterEditor,
	reviewedRoster,
	rosterEditorRun,
} from "./coordinator-team-roster-commit-test-harness.js";
import { planTeamRoster } from "./coordinator-team-roster-plan.js";
import { choice, roster } from "./coordinator-team-roster-plan-test-harness.js";

type Device = RosterEditor["a"];
type Run = ReturnType<typeof rosterEditorRun>;

const relink = (editor: RosterEditor, device: Device, account: string, link = account) =>
	relinkAccount(editor.db.query, personOf(editor, device), { account, link });

const named = ({ deviceId, identityId }: Device) => ({ deviceId, identityId });

/** The preview of the audience as it is stored. */
async function previewSpace(
	editor: RosterEditor,
	entries: Parameters<typeof reviewed>[1] = [team(editor.teamId)],
) {
	const { digest: _digest, ...edit } = await reviewed(editor, entries);
	const preview = await planSpaceAudience(editor.backend, edit);
	if (!("plan" in preview)) throw new Error(preview.reason);
	return preview.plan;
}

function registerEvents(run: Run) {
	it("lets an event add the device when the person links the same account again", () =>
		run(async (editor) => {
			const added = await newDevice(editor);
			await relink(editor, added, "first", "again");
			expect(await previewSpace(editor)).toMatchObject({
				gains: [added.deviceId],
				accountChanged: [],
			});
			await signIn(editor, added);
			expect(await activeIn(editor)).toContain(added.deviceId);
		}));

	it("makes the device wait when the person had another account in between", () =>
		run(async (editor) => {
			const added = await newDevice(editor);
			await relink(editor, added, "second");
			await relink(editor, added, "first", "again");
			await signIn(editor, added);
			expect(await activeIn(editor)).not.toContain(added.deviceId);
			expect(await previewSpace(editor)).toMatchObject({ accountChanged: [named(added)] });
		}));

	it("counts each person alone", () =>
		run(async (editor) => {
			const { db, b, teamId } = editor;
			const added = await newDevice(editor);
			const other = await linkedDevice(editor, "other", { identityId: b.identityId });
			await db.query("INSERT INTO coordinator_team_members VALUES (?, ?)", teamId, b.identityId);
			await relink(editor, other, "second");
			for (const device of [added, other]) await signIn(editor, device);
			const active = await activeIn(editor);
			expect(active).toContain(added.deviceId);
			expect(active).not.toContain(other.deviceId);
		}));
}

function registerAudienceEdits(run: Run) {
	it("names the device in the preview of an audience edit, which can add it", () =>
		run(async (editor) => {
			const { a, b, teamId } = editor;
			const added = await newDevice(editor);
			await relink(editor, added, "second");
			const entries = [team(teamId), identity(b.identityId)];
			const plan = await previewSpace(editor, entries);
			// Neither the device that keeps its access nor somebody else's is named.
			expect(plan).toMatchObject({
				unchanged: [a.deviceId],
				accountChanged: [named(added)],
			});
			expect(plan.gains.toSorted()).toEqual([added.deviceId, b.deviceId].sort());

			const result = await commitSpaceAudience(editor.backend, await reviewed(editor, entries));

			expect(result).toMatchObject({ kind: "committed", accountChanged: [named(added)] });
			expect(await activeIn(editor)).toContain(added.deviceId);
		}));

	it("still names the device after the person has disconnected the second account", () =>
		run(async (editor) => {
			const added = await newDevice(editor);
			await relink(editor, added, "second");
			await disconnectAccount(editor.db.query, personOf(editor, added));
			expect(await previewSpace(editor)).toMatchObject({ accountChanged: [named(added)] });
		}));

	it("refuses to commit an audience edit whose preview didn't name the device", () =>
		run(async (editor) => {
			const added = await newDevice(editor);
			const request = await reviewed(editor, [team(editor.teamId)]);
			await relink(editor, added, "second");
			expect(await commitSpaceAudience(editor.backend, request)).toMatchObject({
				kind: "refused",
				reason: "audience_plan_changed",
			});
			expect(await activeIn(editor)).not.toContain(added.deviceId);
		}));
}

function registerOtherCoordinators(run: Run) {
	// The same Identity ID, in this coordinator's records and in another one's.
	it.each([
		["the coordinator that has its ownership record", "elsewhere", true],
		["another coordinator only", "here", false],
	])("counts an account that changed on %s", (_name, changed, listed) =>
		run(async (editor) => {
			const { db } = editor;
			await confirmFirst(editor);
			const options = { coordinatorId: "elsewhere" };
			const added = await linkedDevice(editor, "new", options);
			await setEnrollment(db, added.deviceId, "identity_id = NULL");
			const here = personOf(editor, added);
			await linkAccount(db.query, here);
			const person = changed === "here" ? here : { ...here, ...options };
			await relinkAccount(db.query, person, { account: "second", link: "second" });
			expect(await previewSpace(editor, [added.entry])).toMatchObject({
				gains: [added.deviceId],
				accountChanged: listed ? [named(added)] : [],
			});
		}),
	);
}

/** The first look at the schema finds no account history, because it's added right after that. */
const beforeUpgrade = ({ backend }: RosterEditor) => ({
	...backend,
	first: async <T>(statement: AuthLinkStatement) => {
		const row = await backend.first<T>(statement);
		return row && "accountHistory" in (row as object) ? { ...row, accountHistory: 0 } : row;
	},
});

function registerUpgrades(run: Run) {
	it("adds nothing when the account history is added while the evidence is read", () =>
		run(async (editor) => {
			const added = await newDevice(editor);
			const request = await reviewed(editor, [team(editor.teamId)]);
			const contents = await reviewedRoster(editor, roster([editor.a]));
			await relink(editor, added, "second");
			const backend = beforeUpgrade(editor);

			await signIn({ backend }, added);
			expect(await activeIn(editor)).not.toContain(added.deviceId);

			const unavailable = { kind: "refused", reason: "audience_unavailable" };
			expect(await commitSpaceAudience(backend, request)).toEqual(unavailable);
			expect(await commitTeamRoster(backend, contents)).toEqual(unavailable);
		}));
}

function registerUnusualRecords(run: Run) {
	/** Somebody else in the group, whose stored ID no edit would accept. */
	const malformed = async (editor: RosterEditor) => {
		await confirmFirst(editor);
		const identityId = ` ${editor.b.identityId} `;
		const other = await linkedDevice(editor, "other", { identityId, omitBinding: true });
		await relink(editor, other, "second");
	};

	it("lets an audience edit end access although somebody else's ID is malformed", () =>
		run(async (editor) => {
			await malformed(editor);
			const request = await reviewed(editor, []);
			expect(await commitSpaceAudience(editor.backend, request)).toMatchObject({
				kind: "committed",
				loses: [editor.a.deviceId],
			});
		}));

	it("lets a roster edit end access although somebody else's ID is malformed", () =>
		run(async (editor) => {
			const { a } = editor;
			await malformed(editor);
			const contents = roster([a], { deviceChoices: [choice(a, "excluded")] });
			expect(await editor.edit(contents)).toMatchObject({
				kind: "committed",
				spaces: [{ loses: [a.deviceId] }],
			});
		}));

	it.each(["a-first", "z-last"])(
		"names both people of a device in a fixed order, with %s",
		(other) =>
			run(async (editor) => {
				const added = await newDevice(editor);
				await relink(editor, added, "second");
				await setEnrollment(editor.db, added.deviceId, `identity_id = '${other}'`);
				const person = { ...personOf(editor, added), identityId: other };
				await linkAccount(editor.db.query, person);
				await relinkAccount(editor.db.query, person, { account: "third", link: "third" });
				const { accountChanged } = await previewSpace(editor, [added.entry]);
				expect(accountChanged.map(({ identityId }) => identityId)).toEqual(
					[other, added.identityId].sort(),
				);
			}),
	);

	it.each([
		["nobody", "identity_id = NULL"],
		["somebody else", "identity_id = 'somebody-else'"],
	])("names a device by its ownership record when its enrollment names %s", (_name, assignment) =>
		run(async (editor) => {
			const added = await newDevice(editor);
			await relink(editor, added, "second");
			await setEnrollment(editor.db, added.deviceId, assignment);
			expect(await previewSpace(editor, [added.entry])).toMatchObject({
				gains: [added.deviceId],
				accountChanged: [named(added)],
			});
		}),
	);
}

function registerRosterEdits(run: Run) {
	it("names the device in the preview of a roster edit, which can add it", () =>
		run(async (editor) => {
			const { b, a } = editor;
			await confirmFirst(editor);
			const added = await linkedDevice(editor, "new", { identityId: b.identityId });
			const contents = roster([a, b]);
			const stale = await reviewedRoster(editor, contents);
			await relink(editor, added, "second");
			expect(await editor.edit(contents, { digest: stale.digest })).toMatchObject({
				kind: "refused",
				reason: "audience_plan_changed",
			});

			const preview = await planTeamRoster(editor.backend, await reviewedRoster(editor, contents));

			const accountChanged = [b, added]
				.map(named)
				.sort((x, y) => (x.deviceId < y.deviceId ? -1 : 1));
			expect(preview).toMatchObject({ plan: { spaces: [{ accountChanged }] } });
			expect(await editor.edit(contents)).toMatchObject({ spaces: [{ accountChanged }] });
			expect(await activeIn(editor)).toContain(added.deviceId);
		}));
}

/** What a changed account means for an event and for an edit. Both stores share it. */
export function registerChangedAccountTests(
	withFixture: (use: (db: AudienceFixture) => Promise<void>) => Promise<void>,
) {
	const run = rosterEditorRun(withFixture, 295_000);
	describe("a changed account and an event", () => registerEvents(run));
	describe("a changed account and an audience edit", () => registerAudienceEdits(run));
	describe("a changed account and a roster edit", () => registerRosterEdits(run));
	describe("a changed account and an upgrade", () => registerUpgrades(run));
	describe("a changed account and another coordinator", () => registerOtherCoordinators(run));
	describe("a changed account and unusual records", () => registerUnusualRecords(run));
}
