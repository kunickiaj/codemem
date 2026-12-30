import { describe, expect, it } from "vitest";
import { audienceRun, snapshot } from "./coordinator-audience-derivation-test-harness.js";
import { editorRun } from "./coordinator-space-audience-commit-test-harness.js";
import { withAudienceDatabase } from "./coordinator-space-audience-sqlite-test-fixture.js";
import { registerSpaceReturnTests } from "./coordinator-space-returns-test-harness.js";

const run = editorRun(
	audienceRun((use) => withAudienceDatabase((fixture) => use(fixture)), 320_000),
);

describe("SQLite returns in a Space edit", () => {
	registerSpaceReturnTests((use) => withAudienceDatabase((fixture) => use(fixture)));
});

const MEMBERS = "coordinator_scope_memberships";
const AUDIT = "coordinator_scope_membership_audit_log";
it.each([
	["skips the return", `BEFORE UPDATE ON ${MEMBERS} BEGIN SELECT RAISE(IGNORE); END`],
	[
		"stores another number",
		`AFTER UPDATE OF status ON ${MEMBERS} WHEN NEW.status = 'active' BEGIN UPDATE ${MEMBERS}
		 SET membership_epoch = 4 WHERE device_id = NEW.device_id; END`,
	],
	[
		"stores another number in the record too",
		`AFTER INSERT ON coordinator_scope_membership_effect_receipts BEGIN
		 UPDATE coordinator_scope_membership_effect_receipts SET membership_epoch = 4
		  WHERE effect_id = NEW.effect_id; END`,
	],
	...["membership_epoch", "previous_membership_epoch"].map((column) => [
		`stores another ${column} in the audit row`,
		`AFTER INSERT ON ${AUDIT} BEGIN
		 UPDATE ${AUDIT} SET ${column} = 4 WHERE event_id = NEW.event_id; END`,
	]),
])("writes nothing when a trigger %s", (_name, trigger) =>
	run(async ({ db, device, edit }) => {
		const a = await device("a", { membership: true });
		await edit([]);
		await db.query(`CREATE TRIGGER changes ${trigger}`);
		const before = await snapshot(db);
		await expect(edit([a.entry], { returning: [a.deviceId] })).rejects.toThrow(
			"space_audience_commit_incomplete",
		);
		expect(await snapshot(db)).toEqual(before);
	}),
);
