import { describe } from "vitest";
import { withAudienceDatabase } from "./coordinator-space-audience-sqlite-test-fixture.js";
import { registerTeamReturnTests } from "./coordinator-team-returns-test-harness.js";

describe("SQLite returns in a Team edit", () => {
	registerTeamReturnTests((use) => withAudienceDatabase((fixture) => use(fixture)));
});
