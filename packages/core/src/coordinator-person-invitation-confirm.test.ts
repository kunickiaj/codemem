import { it } from "vitest";
import { checkPersonDeviceConfirmation } from "./coordinator-person-invitation-confirm-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

it("asks the recipient to confirm the device before any claim on SQLite", () =>
	withSqliteCoordinator(checkPersonDeviceConfirmation));
