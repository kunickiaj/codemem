import { describe } from "vitest";
import { registerNewReviewTests } from "./coordinator-new-review-test-harness.js";
import { withAudienceDatabase } from "./coordinator-space-audience-sqlite-test-fixture.js";

describe("SQLite reviews of a device with access", () => {
	registerNewReviewTests((use) => withAudienceDatabase((fixture) => use(fixture)));
});
