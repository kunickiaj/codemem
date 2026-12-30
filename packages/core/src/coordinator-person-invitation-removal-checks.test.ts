import { describe } from "vitest";
import { registerPersonRemovalCheckTests } from "./coordinator-person-invitation-removal-checks-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

describe("SQLite person invitation removal checks", () => {
	registerPersonRemovalCheckTests(withSqliteCoordinator);
});
