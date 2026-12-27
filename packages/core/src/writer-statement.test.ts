import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import { relayEd25519KeyId } from "./relay-ed25519.js";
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

const COVERED = Object.keys(CONTENT).filter((name) => name !== "metadata_json");
const key = keyPair();

function statement(content: Record<string, unknown> = CONTENT) {
	const created = createWriterStatement(VERSION, content, key);
	if (!created) throw new Error("no statement");
	return created;
}

function verified(value: unknown, content = CONTENT, version = VERSION, publicKey = key.publicKey) {
	return verifyWriterStatement(value, { version, content, publicKey });
}

const digest = (content: Record<string, unknown>) =>
	writerContentDigest(content, VERSION.updatedAt);

describe("writerContentDigest", () => {
	it.each(COVERED)("changes with the covered field %s", (name) => {
		const value = CONTENT[name];
		let other: unknown = "other";
		if (name === "confidence") other = 0.25;
		else if (["facts", "concepts", "files_read", "files_modified"].includes(name)) other = ["z"];

		expect(digest({ ...CONTENT, [name]: other })).not.toBe(digest(CONTENT));
		expect(value).not.toEqual(other);
	});

	it.each(["is_summary", "request", "import_metadata", "visibility"])(
		"changes with the covered metadata key %s",
		(name) => {
			const metadata_json = { ...(CONTENT.metadata_json as object), [name]: "other" };

			expect(digest({ ...CONTENT, metadata_json })).not.toBe(digest(CONTENT));
		},
	);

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

	it("treats an absent field, null and the apply default alike", () => {
		const bare = {};
		const nulls = Object.fromEntries(COVERED.map((name) => [name, null]));
		const defaults = {
			kind: "discovery",
			title: "",
			body_text: "",
			tags_text: "",
			confidence: 0.5,
			created_at: VERSION.updatedAt,
			metadata_json: { request: null },
		};

		expect(digest(nulls)).toBe(digest(bare));
		expect(digest(defaults)).toBe(digest(bare));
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
