/* Session search checks access as the store does that it searches, whose keys can lie elsewhere. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	addPiConversation,
	type DeniableStore,
	openDeniableStore,
} from "../../core/src/space-denial-test-fixtures.js";
import { callCodememToolLocally } from "./local-call.js";

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-session-search-access-"));
	fixture = await openDeniableStore(dir);
	addPiConversation(fixture, "Where is the gateway?");
	// The store was opened with its own keys folder. The default one has no key.
	vi.stubEnv("CODEMEM_KEYS_DIR", join(dir, "no-keys"));
});

afterEach(() => {
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

it("finds a readable session by its Project", async () => {
	const search = async () =>
		JSON.stringify(
			await callCodememToolLocally(fixture.store, "memory_session_search", {
				query: "gateway",
				project: "atlas",
			}),
		);
	expect(await search()).toContain("Where is the gateway?");
	fixture.deny();
	expect(await search()).not.toContain("Where is the gateway?");
});
