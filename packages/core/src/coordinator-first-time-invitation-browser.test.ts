import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe } from "vitest";
import { registerFirstTimeInvitationBrowserTests } from "./coordinator-first-time-invitation-browser-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

/** Set this to a directory to keep the notice pages for screenshots. */
const directory = process.env.CODEMEM_PAGE_CAPTURE_DIR;

describe("SQLite first-time Team invitation browser steps", () => {
	registerFirstTimeInvitationBrowserTests(withSqliteCoordinator, {
		capturePage: directory
			? (name, html) => writeFile(join(directory, `${name}.html`), html)
			: undefined,
	});
});
