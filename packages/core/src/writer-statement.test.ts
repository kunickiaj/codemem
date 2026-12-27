import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ALLOWED_MEMORY_KINDS } from "./memory-kinds.js";
import { relayEd25519KeyId } from "./relay-ed25519.js";
import { receivedTagsText } from "./tags.js";
import {
	createWriterStatement,
	verifyWriterStatement,
	type WrittenVersion,
	writerContentDigest,
	writerKeyId,
} from "./writer-statement.js";

function keyPair(): { publicKey: string; privateKey: KeyObject } {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
	const header = Buffer.from("0000000b7373682d6564323535313900000020", "hex");
	return {
		publicKey: `ssh-ed25519 ${Buffer.concat([header, raw]).toString("base64")}`,
		privateKey,
	};
}

const VERSION: WrittenVersion = {
	entityId: "memory-source-v1:d3JpdGVy:0c1f4b0e-58c4-4a86-9e2c-8a1d1f8b3c11",
	rev: 3,
	updatedAt: "2026-12-26T10:00:00.000Z",
	writer: "writer",
	scopeId: "scope-a",
};

const CONTENT: Record<string, unknown> = {
	kind: "decision",
	title: "Title",
	subtitle: null,
	body_text: "Body",
	narrative: "Narrative",
	tags_text: "one two",
	facts: ["a", "b"],
	concepts: [],
	files_read: ["x.ts"],
	files_modified: null,
	visibility: "shared",
	workspace_id: "shared:default",
	workspace_kind: "shared",
	trust_state: "trusted",
	actor_id: "actor",
	actor_display_name: "Person",
	origin_device_id: "writer",
	origin_source: "cli",
	project: "alpha",
	created_at: "2026-12-25T10:00:00.000Z",
	confidence: 0.75,
	metadata_json: { is_summary: true, request: "r", clock_device_id: "writer" },
};

const NAMES = ["actor_id", "actor_display_name", "origin_device_id"];
const COVERED = Object.keys(CONTENT).filter((name) => ![...NAMES, "metadata_json"].includes(name));
const key = keyPair();

function statement(content: Record<string, unknown> = CONTENT) {
	const created = createWriterStatement(VERSION, content, key);
	if (!created) throw new Error("no statement");
	return created;
}

function verified(value: unknown, content = CONTENT, version = VERSION, publicKey = key.publicKey) {
	return verifyWriterStatement(value, { version, content, publicKey });
}

const digest = (content: Record<string, unknown>) => writerContentDigest(content, VERSION);

describe("writerContentDigest", () => {
	it.each(COVERED)("changes with the covered field %s", (name) => {
		const value = CONTENT[name];
		let other: unknown = "other";
		if (name === "confidence") other = 0.25;
		else if (["facts", "concepts", "files_read", "files_modified"].includes(name)) other = ["z"];

		expect(digest({ ...CONTENT, [name]: other })).not.toBe(digest(CONTENT));
		expect(value).not.toEqual(other);
	});

	it.each([
		["is_summary", "other"],
		["request", "other"],
		["import_metadata", { request: "old" }],
		["visibility", "other"],
	])("changes with the covered metadata key %s", (name, value) => {
		const metadata_json = { ...(CONTENT.metadata_json as object), [name]: value };

		expect(digest({ ...CONTENT, metadata_json })).not.toBe(digest(CONTENT));
	});

	it("leaves out earlier import metadata that a receiver drops", () => {
		const metadata_json = { ...(CONTENT.metadata_json as object), import_metadata: "other" };

		expect(digest({ ...CONTENT, metadata_json })).toBe(digest(CONTENT));
	});

	it("leaves out what differs between devices", () => {
		const metadata_json = {
			...(CONTENT.metadata_json as object),
			clock_device_id: "another",
			last_scope_reassignment: { operation_id: "x" },
			legacy_source_receipt: {},
		};
		const local = { session_id: 41, user_prompt_id: 7, prompt_number: 2, scope_id: "other" };

		expect(digest({ ...CONTENT, ...local, metadata_json })).toBe(digest(CONTENT));
	});

	it("leaves out the person and origin, wherever the content names them", () => {
		const metadata = CONTENT.metadata_json as object;
		const names = Object.fromEntries(NAMES.map((name) => [name, "other"]));
		const named = {
			...CONTENT,
			...names,
			metadata_json: { ...metadata, ...names, import_metadata: { ...names, request: "old" } },
		};
		const unnamed = {
			...CONTENT,
			...Object.fromEntries(NAMES.map((name) => [name, null])),
			metadata_json: { ...metadata, import_metadata: { request: "old" } },
		};

		expect(digest(named)).toBe(digest(unnamed));
		expect(digest(named)).not.toBe(digest(CONTENT));
	});

	it("treats an absent field, null and the apply default alike", () => {
		const bare = { tags_text: "tag" };
		const nulls = { ...Object.fromEntries(COVERED.map((name) => [name, null])), ...bare };
		const defaults = {
			kind: "discovery",
			title: "",
			body_text: "",
			tags_text: "tag",
			confidence: 0.5,
			created_at: VERSION.updatedAt,
			metadata_json: { request: null },
		};

		expect(digest(nulls)).toBe(digest(bare));
		expect(digest(defaults)).toBe(digest(bare));
	});

	it("derives tags for a memory sent without any, as a receiver stores them", () => {
		const bare = { ...CONTENT, tags_text: "" };
		const derived = { ...CONTENT, tags_text: receivedTagsText(bare) };

		expect(derived.tags_text).toBe("decision x-ts");
		expect(digest(bare)).toBe(digest(derived));
		expect(digest({ ...CONTENT, tags_text: null })).toBe(digest(derived));
		expect(digest({ ...CONTENT, tags_text: " decision\n x-ts " })).toBe(digest(derived));
		expect(digest({ ...CONTENT, tags_text: "x-ts decision" })).not.toBe(digest(derived));
	});

	it.each([...ALLOWED_MEMORY_KINDS])("derives a tag from the kind %s alone", (kind) => {
		expect(receivedTagsText({ kind })).not.toBe("");
	});

	it("fills and trims the other fields as a receiver does", () => {
		const { visibility, workspace_id, workspace_kind, trust_state, ...rest } = CONTENT;
		const filled = {
			...rest,
			visibility: "shared",
			workspace_id: "shared:default",
			workspace_kind: "shared",
			trust_state: "trusted",
		};

		expect(digest(rest)).toBe(digest(filled));
		expect(digest({ ...CONTENT, project: " alpha " })).toBe(digest(CONTENT));
		expect(digest({ ...CONTENT, project: "  " })).toBe(digest({ ...CONTENT, project: null }));
	});

	it.each([
		["a number for a text", { title: 4 }],
		["a string for a list", { facts: '["a"]' }],
		["a string for a number", { confidence: "0.5" }],
		["a non-object for the metadata", { metadata_json: "{}" }],
		["a number canonical JSON refuses", { confidence: -0 }],
		["a metadata value canonical JSON refuses", { metadata_json: { request: Number.NaN } }],
	])("has no digest and doesn't throw for %s", (_label, change) => {
		expect(digest({ ...CONTENT, ...change })).toBeNull();
	});
});

describe("tags for lists with entries that aren't text", () => {
	const nested = JSON.parse(`${"[".repeat(50_000)}"deep"${"]".repeat(50_000)}`);

	it.each<[string, unknown]>([
		["an object that can't be turned into text", { toString: null }],
		["another object", { name: "Relay" }],
		["a list", ["Relay"]],
		["a list nested too deep to turn into text", nested],
		["null", null],
		["a number", 5],
	])("derives tags from the other entries beside %s", (_label, entry) => {
		const lists = {
			concepts: ["Sync", entry, "Relay"],
			files_read: [entry, "src/a.ts"],
			files_modified: [entry],
		};

		expect(receivedTagsText({ kind: "decision", ...lists })).toBe("decision sync relay a-ts src");
		expect(receivedTagsText({ title: "Relay limits", concepts: [entry] })).toBe("relay limits");
		expect(receivedTagsText({ tags_text: " set ", ...lists })).toBe("set");
	});

	it("covers a list entry that no tag comes from", () => {
		const entry = { toString: null, note: "x" };
		const bare = { ...CONTENT, tags_text: "", concepts: [entry] };
		const without = { ...bare, concepts: [] };

		expect(receivedTagsText(bare)).toBe(receivedTagsText(without));
		expect(digest(bare)).not.toBeNull();
		expect(digest(bare)).not.toBe(digest(without));
		expect(digest(bare)).not.toBe(digest({ ...bare, concepts: [{ ...entry, note: "y" }] }));
	});
});

describe("writer statements", () => {
	it("verifies under the writer's key for the same version and content", () => {
		const created = statement();

		expect(verified(created)).toEqual(created);
	});

	it.each([
		["another memory", { entityId: "other" }],
		["another revision", { rev: 4 }],
		["another time", { updatedAt: "2026-12-26T10:00:01.000Z" }],
		["another writer", { writer: "other" }],
		["another Space", { scopeId: "scope-b" }],
	])("doesn't verify for %s", (_label, change) => {
		expect(verified(statement(), CONTENT, { ...VERSION, ...change })).toBeNull();
	});

	it("doesn't verify for changed content", () => {
		expect(verified(statement(), { ...CONTENT, body_text: "Edited" })).toBeNull();
	});

	it("doesn't verify under another key, even one named by the payload", () => {
		const other = keyPair();
		const renamed = statement().payload.replace(
			writerKeyId(key.publicKey) as string,
			writerKeyId(other.publicKey) as string,
		);

		expect(verified(statement(), CONTENT, VERSION, other.publicKey)).toBeNull();
		expect(
			verified({ ...statement(), payload: renamed }, CONTENT, VERSION, other.publicKey),
		).toBeNull();
	});

	it.each([
		["null", null],
		["a string", "statement"],
		["no signature", { payload: "{}" }],
		["an extra field", { ...statement(), extra: 1 }],
		["a payload that isn't JSON", { payload: "{", signature: statement().signature }],
		["a payload with another field", { payload: '{"op_type":"upsert"}', signature: "AA==" }],
		["a signature that isn't 64 bytes", { payload: statement().payload, signature: "AA==" }],
	])("reads %s as no statement", (_label, value) => {
		expect(verified(value)).toBeNull();
	});

	it("gives no statement for content without a covered form", () => {
		expect(createWriterStatement(VERSION, { ...CONTENT, title: 4 }, key)).toBeNull();
	});

	it("names the key as the relay does", async () => {
		expect(writerKeyId(key.publicKey)).toBe(await relayEd25519KeyId(key.publicKey));
	});
});
