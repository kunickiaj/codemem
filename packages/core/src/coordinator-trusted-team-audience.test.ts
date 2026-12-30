import { describe } from "vitest";
import type { AudienceFixture } from "./coordinator-audience-derivation-test-harness.js";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import { fixtureOf } from "./coordinator-space-audience-sqlite-test-fixture.js";
import { registerTrustedTeamAudienceTests } from "./coordinator-trusted-team-audience-test-harness.js";

/** The whole store, because an event also reads the account links. */
async function withStore(use: (db: AudienceFixture) => Promise<void>) {
	const opened = setupStore("SQLite");
	try {
		await use(fixtureOf(opened));
	} finally {
		await opened.store.close();
	}
}

describe("SQLite audience work that needs a trusted removal history", () => {
	registerTrustedTeamAudienceTests(withStore);
});
