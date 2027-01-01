import { describe, expect, it, vi } from "vitest";
import { type MemoryReachColumns, storedMemoryReach } from "./sync-replication.js";

const TEAM = "space-team";
const AUTHOR = "actor-author";
const PERSONAL = `personal:${AUTHOR}`;

function memory(
	fields: Partial<MemoryReachColumns> & { metadata?: unknown } = {},
): MemoryReachColumns {
	const { metadata, ...columns } = fields;
	return {
		visibility: "shared",
		workspace_id: null,
		workspace_kind: null,
		actor_id: AUTHOR,
		metadata_json: metadata === undefined ? "{}" : JSON.stringify(metadata),
		...columns,
	};
}

const SHARED = { private: false, reachesMembers: true };
const ONLY_ME = { visibility: "private" };
const PRIVATE_STAYS = { private: true, reachesMembers: false };

describe("storedMemoryReach in a shared Space", () => {
	it.each([
		["a shared memory", memory()],
		["a memory with no visibility anywhere", memory({ visibility: null })],
		[
			"a memory whose metadata says shared",
			memory({ visibility: null, metadata: { visibility: "shared" } }),
		],
		[
			"a memory whose metadata is not an object",
			memory({ visibility: null, metadata: ["private"] }),
		],
		[
			"a memory whose metadata is not JSON",
			memory({ visibility: null, metadata_json: "{not json" }),
		],
	])("sends %s to the Space's members", (_name, row) => {
		expect(storedMemoryReach(row, TEAM)).toEqual(SHARED);
	});

	it.each([
		["visibility private", memory({ visibility: "private" })],
		["visibility personal", memory({ visibility: "personal" })],
		["visibility in another case", memory({ visibility: " Private " })],
		["a visibility it does not know", memory({ visibility: "team-only" })],
		[
			"private in its metadata only",
			memory({ visibility: null, metadata: { visibility: "private" } }),
		],
		[
			"a metadata visibility that is a number",
			memory({ visibility: null, metadata: { visibility: 1 } }),
		],
		[
			"a metadata visibility that is a boolean",
			memory({ visibility: null, metadata: { visibility: false } }),
		],
		["a personal workspace kind", memory({ workspace_kind: "personal" })],
		[
			"a personal workspace kind in its metadata",
			memory({ metadata: { workspace_kind: "personal" } }),
		],
		["a personal workspace ID", memory({ workspace_id: PERSONAL })],
		["a personal workspace ID in its metadata", memory({ metadata: { workspace_id: PERSONAL } })],
		["shared in its row and private in its metadata", memory({ metadata: ONLY_ME })],
		[
			"a shared workspace in its row and a personal one in its metadata",
			memory({
				workspace_kind: "shared",
				workspace_id: "shared:default",
				metadata: { workspace_kind: "personal", workspace_id: PERSONAL },
			}),
		],
		["private with no author", memory({ visibility: "private", actor_id: null })],
		[
			"private with the author in its metadata",
			memory({ visibility: "private", actor_id: null, metadata: { actor_id: AUTHOR } }),
		],
		[
			"a personal workspace of one person and the author ID of another",
			memory({ visibility: "private", workspace_id: "personal:someone-else" }),
		],
	])("keeps a memory with %s from every other device", (_name, row) => {
		expect(storedMemoryReach(row, TEAM)).toEqual(PRIVATE_STAYS);
	});
});

describe("storedMemoryReach on metadata that is not JSON", () => {
	it("logs nothing, because the check reads every memory this device wrote", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		storedMemoryReach(memory({ visibility: null, metadata_json: "{not json" }), TEAM);

		expect(warn).not.toHaveBeenCalled();
		warn.mockRestore();
	});
});

describe("storedMemoryReach in a personal Space", () => {
	it("keeps its author's private memory from that Space's members", () => {
		expect(storedMemoryReach(memory({ visibility: "private" }), PERSONAL)).toEqual(PRIVATE_STAYS);
	});

	it("keeps another author's private memory from that Space's members", () => {
		expect(
			storedMemoryReach(memory({ visibility: "private", actor_id: "someone-else" }), PERSONAL),
		).toEqual(PRIVATE_STAYS);
	});

	it.each([
		[
			"a blank author ID and another author in its metadata",
			memory({ visibility: "private", actor_id: "", metadata: { actor_id: "someone-else" } }),
		],
		[
			"a blank workspace and another person's workspace in its metadata",
			memory({
				visibility: "private",
				workspace_id: " ",
				metadata: { workspace_id: "personal:someone-else" },
			}),
		],
		[
			"its author's workspace and another person's workspace in its metadata",
			memory({
				visibility: "private",
				workspace_id: PERSONAL,
				metadata: { workspace_id: "personal:someone-else" },
			}),
		],
	])("keeps a private memory with %s from that Space's members", (_name, row) => {
		expect(storedMemoryReach(row, PERSONAL)).toEqual(PRIVATE_STAYS);
	});

	it("keeps a private memory whose blank fields leave its metadata naming its author", () => {
		const row = memory({
			visibility: "private",
			actor_id: "",
			workspace_id: "",
			metadata: { actor_id: AUTHOR, workspace_id: PERSONAL },
		});
		expect(storedMemoryReach(row, PERSONAL)).toEqual(PRIVATE_STAYS);
	});

	it.each([
		["author", { actor_id: "local:local" }],
		["workspace", { workspace_id: "personal:local:local" }],
		["author and workspace", { actor_id: "local:local", workspace_id: "personal:local:local" }],
	])("keeps a private memory whose metadata still has the placeholder %s", (_name, metadata) => {
		const row = memory({ visibility: "private", workspace_id: PERSONAL, metadata });
		expect(storedMemoryReach(row, PERSONAL)).toEqual(PRIVATE_STAYS);
		expect(storedMemoryReach(row, TEAM)).toEqual(PRIVATE_STAYS);
	});

	it("keeps a private memory whose only author is the placeholder from that Space's members", () => {
		const row = memory({
			visibility: "private",
			actor_id: "",
			metadata: { actor_id: "local:local" },
		});
		expect(storedMemoryReach(row, PERSONAL)).toEqual(PRIVATE_STAYS);
	});

	it("keeps a private memory whose metadata names another device's author from that Space's members", () => {
		const row = memory({ visibility: "private", metadata: { actor_id: "local:other-device" } });
		expect(storedMemoryReach(row, PERSONAL)).toEqual(PRIVATE_STAYS);
	});

	it("treats a shared memory filed there as that Space's own", () => {
		expect(storedMemoryReach(memory(), PERSONAL)).toEqual({ private: true, reachesMembers: true });
	});
});
