import { describe } from "vitest";
import { registerPersonInvitationJoinRouteTests } from "./coordinator-person-invitation-join-route-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

describe("an invited person's own requests on SQLite", () => {
	registerPersonInvitationJoinRouteTests(withSqliteCoordinator);
});
