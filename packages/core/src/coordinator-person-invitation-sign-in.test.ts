import { it } from "vitest";
import { checkPersonSignInStarts } from "./coordinator-person-invitation-sign-in-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

it("starts a person invitation sign-in only for a proven device and a usable link on SQLite", () =>
	withSqliteCoordinator(checkPersonSignInStarts));
