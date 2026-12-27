/**
 * A signed statement by the device that wrote a version of a memory. It travels beside the
 * content as `author_statement` and says which content the writer sent as which version in which
 * Space. A statement proves a device, never a person.
 *
 * The digest is over the content as it is on the wire, so the writer and a receiver compute it
 * from the same object. The covered fields are part of the format: changing them needs a new
 * domain string.
 */
import {
	createHash,
	createPrivateKey,
	createPublicKey,
	type KeyObject,
	sign,
	verify,
} from "node:crypto";
import type { Database } from "./db.js";
import { canonicalRecipientPolicyJson } from "./recipient-policy-identifiers.js";
import { parseRelayEd25519PublicKey } from "./relay-ed25519.js";
import { loadEnrolledSigningKey } from "./sync-identity.js";

export const AUTHOR_STATEMENT_FIELD = "author_statement";

export interface WriterStatement {
	payload: string;
	signature: string;
}

/** The version a statement is about: the memory, its clock and the Space it is filed in. */
export interface WrittenVersion {
	entityId: string;
	rev: number;
	updatedAt: string;
	writer: string;
	scopeId: string;
}

const DOMAIN = "codemem-writer-statement/1\0";
const MAX_PAYLOAD_BYTES = 4096;
const PAYLOAD_KEYS = [
	"content_sha256",
	"entity_id",
	"key_id",
	"op_type",
	"rev",
	"scope_id",
	"updated_at",
	"writer",
].join(",");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

type Kind = "text" | "list" | "number";

/** Each covered field with its type and what an absent or null value stands for. */
const COVERED_FIELDS: ReadonlyArray<readonly [name: string, kind: Kind, absent: unknown]> = [
	["kind", "text", "discovery"],
	["title", "text", ""],
	["subtitle", "text", null],
	["body_text", "text", ""],
	["narrative", "text", null],
	["tags_text", "text", ""],
	["facts", "list", null],
	["concepts", "list", null],
	["files_read", "list", null],
	["files_modified", "list", null],
	["visibility", "text", null],
	["workspace_id", "text", null],
	["workspace_kind", "text", null],
	["trust_state", "text", null],
	["actor_id", "text", null],
	["actor_display_name", "text", null],
	["origin_device_id", "text", null],
	["origin_source", "text", null],
	["project", "text", null],
	["confidence", "number", 0.5],
];

const COVERED_METADATA = [
	"subtitle",
	"narrative",
	"facts",
	"concepts",
	"files_read",
	"files_modified",
	"request",
	"request_original",
	"outcome",
	"plan",
	"completed",
	"learned",
	"investigated",
	"next",
	"next_steps",
	"notes",
	"summary",
	"import_metadata",
	"actor_id",
	"actor_display_name",
	"origin_device_id",
	"origin_source",
	"visibility",
	"workspace_id",
	"workspace_kind",
	"trust_state",
	"is_summary",
];

const HAS_KIND: Record<Kind, (value: unknown) => boolean> = {
	text: (value) => typeof value === "string",
	list: (value) => Array.isArray(value),
	number: (value) => typeof value === "number",
};

/** A value of another type than the field's has no covered form, so it throws. */
function coveredValue(value: unknown, kind: Kind, absent: unknown): unknown {
	if (value === undefined || value === null) return absent;
	if (!HAS_KIND[kind](value)) throw new TypeError("writer_statement_field_type");
	return value;
}

function coveredMetadata(value: unknown): Record<string, unknown> {
	if (value === undefined || value === null) return {};
	if (typeof value !== "object" || Array.isArray(value))
		throw new TypeError("writer_statement_metadata_type");
	const metadata = value as Record<string, unknown>;
	const present = COVERED_METADATA.filter(
		(key) => Object.hasOwn(metadata, key) && metadata[key] !== null,
	);
	return Object.fromEntries(present.map((key) => [key, metadata[key]]));
}

/**
 * The digest of a version's covered content as it is on the wire, or null when a field has a type
 * the format doesn't cover. A missing creation time stands for the version's own time.
 */
export function writerContentDigest(
	content: Record<string, unknown>,
	updatedAt: string,
): string | null {
	try {
		const covered = [
			...COVERED_FIELDS.map(([name, kind, absent]) => coveredValue(content[name], kind, absent)),
			coveredValue(content.created_at, "text", updatedAt),
			coveredMetadata(content.metadata_json),
		];
		return createHash("sha256").update(canonicalRecipientPolicyJson(covered), "utf8").digest("hex");
	} catch {
		return null;
	}
}

/** The same value as `relayEd25519KeyId`, computed without waiting. Null for an unreadable key. */
export function writerKeyId(publicKey: string): string | null {
	try {
		const { wireKey } = parseRelayEd25519PublicKey(publicKey.trim());
		return createHash("sha256").update(wireKey).digest("hex");
	} catch {
		return null;
	}
}

function signedBytes(payload: string): Buffer {
	return Buffer.from(`${DOMAIN}${payload}`, "utf8");
}

function privateKeyObject(key: Buffer): KeyObject {
	try {
		return createPrivateKey(key);
	} catch {
		return createPrivateKey({ key, format: "pem", type: "pkcs8" });
	}
}

/** Null when the content has no covered form. */
export function createWriterStatement(
	version: WrittenVersion,
	content: Record<string, unknown>,
	key: { publicKey: string; privateKey: KeyObject },
): WriterStatement | null {
	const digest = writerContentDigest(content, version.updatedAt);
	const keyId = writerKeyId(key.publicKey);
	if (!digest || !keyId) return null;
	const payload = JSON.stringify({
		op_type: "upsert",
		entity_id: version.entityId,
		rev: version.rev,
		updated_at: version.updatedAt,
		writer: version.writer,
		key_id: keyId,
		scope_id: version.scopeId,
		content_sha256: digest,
	});
	if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) return null;
	const signature = sign(null, signedBytes(payload), key.privateKey);
	return { payload, signature: signature.toString("base64") };
}

/** The statement's two strings, or null for anything else. Nothing is verified. */
export function parseWriterStatement(value: unknown): WriterStatement | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const { payload, signature, ...rest } = value as Record<string, unknown>;
	if (typeof payload !== "string" || typeof signature !== "string") return null;
	if (Object.keys(rest).length > 0 || Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) return null;
	return { payload, signature };
}

function payloadRecord(payload: string): Record<string, unknown> | null {
	try {
		const parsed: unknown = JSON.parse(payload);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const record = parsed as Record<string, unknown>;
		return Object.keys(record).sort().join(",") === PAYLOAD_KEYS ? record : null;
	} catch {
		return null;
	}
}

function namesVersion(record: Record<string, unknown>, version: WrittenVersion): boolean {
	return (
		record.op_type === "upsert" &&
		record.entity_id === version.entityId &&
		record.rev === version.rev &&
		record.updated_at === version.updatedAt &&
		record.writer === version.writer &&
		record.scope_id === version.scopeId
	);
}

function signatureHolds(statement: WriterStatement, publicKey: string): boolean {
	const signature = Buffer.from(statement.signature, "base64");
	if (signature.length !== 64 || signature.toString("base64") !== statement.signature) return false;
	try {
		const { rawKey } = parseRelayEd25519PublicKey(publicKey.trim());
		const key = createPublicKey({
			key: Buffer.concat([ED25519_SPKI_PREFIX, rawKey]),
			format: "der",
			type: "spki",
		});
		return verify(null, signedBytes(statement.payload), key, signature);
	} catch {
		return false;
	}
}

/**
 * Whether this is the writer's statement, under this key, about exactly this version and content.
 * It says nothing about whether the key is one to trust: the caller passes the writer's pin.
 */
export function verifyWriterStatement(
	value: unknown,
	expected: { version: WrittenVersion; content: Record<string, unknown>; publicKey: string },
): WriterStatement | null {
	const statement = parseWriterStatement(value);
	if (!statement) return null;
	const record = payloadRecord(statement.payload);
	if (!record || !namesVersion(record, expected.version)) return null;
	if (record.key_id !== writerKeyId(expected.publicKey)) return null;
	const digest = writerContentDigest(expected.content, expected.version.updatedAt);
	if (!digest || record.content_sha256 !== digest) return null;
	return signatureHolds(statement, expected.publicKey) ? statement : null;
}

/** Signs for this store's own device. */
export interface WriterSigner {
	deviceId: string;
	/** Null unless this device is the version's writer and the content has a covered form. */
	statementFor(version: WrittenVersion, content: Record<string, unknown>): WriterStatement | null;
}

/**
 * The signer for the identity in this store, or null when the store has none or its private key
 * can't be read. A missing statement never stops a send.
 */
export function createWriterSigner(db: Database, keysDir: string | undefined): WriterSigner | null {
	const row = db.prepare("SELECT device_id, public_key, fingerprint FROM sync_device").get() as
		| { device_id: string; public_key: string; fingerprint: string }
		| undefined;
	if (!row) return null;
	const identity = {
		deviceId: row.device_id,
		publicKey: row.public_key,
		fingerprint: row.fingerprint,
	};
	let privateKey: KeyObject;
	try {
		const stored = loadEnrolledSigningKey(keysDir, identity);
		if (!stored) return null;
		privateKey = privateKeyObject(stored);
	} catch {
		return null;
	}
	const key = { publicKey: identity.publicKey, privateKey };
	return {
		deviceId: identity.deviceId,
		statementFor: (version, content) =>
			version.writer === identity.deviceId ? createWriterStatement(version, content, key) : null,
	};
}
