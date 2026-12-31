import { describe } from "vitest";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";
import { registerSpaceSaveInvitationTests } from "./coordinator-space-save-invitations-test-harness.js";

describe("SQLite Space saves and person invitations", () => {
	registerSpaceSaveInvitationTests(withSqliteCoordinator);
});
