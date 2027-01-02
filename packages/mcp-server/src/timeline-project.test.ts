/* The Project that memory_expand matches in a session with a memory that isn't readable. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type DeniableStore,
	openDeniableStore,
} from "../../core/src/space-denial-test-fixtures.js";
import { callCodememToolLocally } from "./local-call.js";

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-timeline-project-"));
	fixture = await openDeniableStore(dir);
	const { store, spaces } = fixture;
	store.db
		.prepare("UPDATE sessions SET project = 'hidden-project' WHERE id = ?")
		.run(spaces.sessionId);
	store.db
		.prepare("UPDATE memory_items SET project = 'own-label' WHERE id = ?")
		.run(spaces.personalId);
});

afterEach(() => {
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

/** Whether the memory is found in the Project, or else the reason it isn't. */
async function expandIn(
	project: string,
	id = fixture.spaces.personalId,
): Promise<"found" | string[]> {
	const outcome = await callCodememToolLocally(fixture.store, "memory_expand", {
		ids: [id],
		project,
	});
	if (!outcome.ok) throw new Error(outcome.error);
	const { anchors, errors } = outcome.result as {
		anchors: { id: number }[];
		errors: { code: string }[];
	};
	return anchors.length > 0 ? "found" : errors.map(({ code }) => code);
}

it("matches a memory by its own label once its session is withheld", async () => {
	expect(await expandIn("hidden-project")).toBe("found");
	expect(await expandIn("own-label")).toEqual(["PROJECT_MISMATCH"]);
	fixture.deny();
	expect(await expandIn("hidden-project")).toEqual(["PROJECT_MISMATCH"]);
	expect(await expandIn("own-label")).toBe("found");
});

it("gives no answer when access ends meanwhile", async () => {
	const { store, spaces, dbPath, deny } = fixture;
	const timeline = store.timeline.bind(store);
	vi.spyOn(store, "timeline").mockImplementationOnce((...args) => {
		const other = connect(dbPath);
		deny(undefined, other);
		other.close();
		return timeline(...args);
	});
	// A reason would tell that the memory was, or wasn't, in this Project.
	await expect(expandIn("hidden-project", spaces.unauthorizedId)).rejects.toThrow(
		"may not read it any more",
	);
	expect(await expandIn("hidden-project", spaces.unauthorizedId)).toEqual(["NOT_FOUND"]);
});

it.each(["2027-01-01T00:00:00Z", ""])(
	"says that a memory with deletion time %j isn't found",
	async (at) => {
		const { store, spaces } = fixture;
		store.db
			.prepare("UPDATE memory_items SET deleted_at = ? WHERE id = ?")
			.run(at, spaces.personalId);

		expect(await expandIn("hidden-project")).toEqual(["NOT_FOUND"]);
		expect(await expandIn("own-label")).toEqual(["NOT_FOUND"]);
	},
);
