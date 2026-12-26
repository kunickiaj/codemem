import { describe } from "vitest";
import { withAudienceDatabase } from "./coordinator-space-audience-sqlite-test-fixture.js";
import { registerTeamRefusalTests } from "./coordinator-team-refusals-test-harness.js";

describe("SQLite Team refusals", () => {
	registerTeamRefusalTests((use) => withAudienceDatabase((fixture) => use(fixture)));
});
