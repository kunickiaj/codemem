import { it } from "vitest";
import { checkPendingClaimStorage } from "./coordinator-person-invitation-claim-storage-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

it("stores only a pending claim from one consumed person invitation sign-in on SQLite", () =>
	withSqliteCoordinator(checkPendingClaimStorage));
