import { it } from "vitest";
import { checkPersonInvitationClaims } from "./coordinator-person-invitation-claim-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

it("claims a person invitation by verified account and proven device on SQLite", () =>
	withSqliteCoordinator(checkPersonInvitationClaims));
