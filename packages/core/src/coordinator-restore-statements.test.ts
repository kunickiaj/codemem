import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";

const DOCS = new URL("../../../docs/cloudflare-coordinator-deployment.md", import.meta.url);

/** The statements that an admin runs after a restore, as the docs print them: to close, to compare. */
function documentedStatements(): [close: string, compare: string] {
	const [, section = ""] = readFileSync(DOCS, "utf8").split("### Restore a backup");
	const [close, compare] = [...section.matchAll(/```sql\n([\s\S]*?)```/gu)].map(([, sql]) => sql);
	if (!close || !compare) throw new Error("The docs have no statements for a restore.");
	return [close, compare];
}

let store: BetterSqliteCoordinatorStore;
beforeEach(() => {
	store = new BetterSqliteCoordinatorStore(":memory:");
});
afterEach(() => store.close());

it("closes what a restored backup opens again", async () => {
	// Arrange
	const later = new Date(Date.now() + 3_600_000).toISOString();
	await store.createGroup("group");
	const invite = await store.createInvite({
		groupId: "group",
		policy: "auto_admit",
		expiresAt: later,
	});
	expect(await store.getInviteByToken(invite.token)).not.toBeNull();
	store.db.exec(`INSERT INTO coordinator_bootstrap_grants VALUES
	  ('grant', 'group', 'seed', 'worker', '${later}', 'then', NULL, NULL);
	 INSERT INTO coordinator_auth_sessions VALUES ('coordinator', 'session', '${"a".repeat(64)}',
	  '${"b".repeat(64)}', 'link', 'person', 'issuer', 'subject', '${"c".repeat(64)}',
	  1000, 28801000, NULL)`);

	// Act
	const [close, compare] = documentedStatements();
	store.db.exec(close);
	store.db.exec(compare);

	// Assert
	expect(await store.getInviteByToken(invite.token)).toBeNull();
	const now = Date.now();
	const read = (sql: string) => store.db.prepare(sql).pluck().get() as string;
	const closed = [
		Date.parse(read("SELECT revoked_at FROM coordinator_invites")),
		Date.parse(read("SELECT revoked_at FROM coordinator_bootstrap_grants")),
		Number(read("SELECT revoked_at_ms FROM coordinator_auth_sessions")),
	];
	for (const at of closed) expect(Math.abs(now - at)).toBeLessThan(5_000);
});
