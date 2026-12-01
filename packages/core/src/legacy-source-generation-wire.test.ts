import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	LEGACY_SOURCE_GENERATION_PARAM,
	legacySourceGenerationFields,
	legacySourceResponseMatches,
	parseLegacySourceGeneration,
	readLegacySourceBodyAdmission,
	readLegacySourceQueryAdmission,
	setLegacySourceGenerationQuery,
} from "./legacy-source-generation-wire.js";
import {
	buildDirectPeerCanonicalRequest,
	type VerifyDirectPeerSignatureOptions,
	verifyDirectPeerSignature,
} from "./sync-auth.js";

const scopeId = "legacy:old/scope";
const recipient = "receiving-device";
const admission = { sourceScopeId: scopeId, generation: 0 };
const generationField = LEGACY_SOURCE_GENERATION_PARAM;
const badGeneration = "legacy_source_generation_invalid";

function signatureFixture(method: string, pathWithQuery: string, bodyBytes = Buffer.alloc(0)) {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const keyType = Buffer.from("ssh-ed25519");
	const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
	const ssh = Buffer.concat([
		Buffer.from([0, 0, 0, keyType.length]),
		keyType,
		Buffer.from([0, 0, 0, raw.length]),
		raw,
	]);
	const timestamp = String(Math.floor(Date.now() / 1000));
	const nonce = "isolated-v3-generation";
	const canonical = buildDirectPeerCanonicalRequest(
		method,
		pathWithQuery,
		timestamp,
		nonce,
		bodyBytes,
		recipient,
	);
	const signature = `v3:${sign(null, canonical, privateKey).toString("base64")}`;
	const request = {
		method,
		pathWithQuery,
		bodyBytes,
		timestamp,
		nonce,
		signature,
		recipientId: recipient,
		expectedRecipientId: recipient,
		publicKey: `ssh-ed25519 ${ssh.toString("base64")}`,
	};
	return (overrides: Partial<VerifyDirectPeerSignatureOptions> = {}) =>
		verifyDirectPeerSignature({ ...request, ...overrides });
}

describe("signed scope and generation", () => {
	it.each(["/v1/ops", "/v1/snapshot"])(
		"authenticates the exact scope and generation in a signed GET to %s",
		(path) => {
			const query = new URLSearchParams({
				scope_id: scopeId,
				generation: "17",
				snapshot_id: "boundary-a",
			});
			setLegacySourceGenerationQuery(query, admission);
			expect(query.get("generation")).toBe("17");
			expect(query.get(generationField)).toBe("0");
			const verify = signatureFixture("GET", `${path}?${query}`);
			expect(verify()).toEqual({ status: "valid", version: "v3" });
			expect(readLegacySourceQueryAdmission(scopeId, query)).toEqual(admission);

			const changed = new URLSearchParams(query);
			changed.set(generationField, "1");
			expect(verify({ pathWithQuery: `${path}?${changed}` })).toMatchObject({
				status: "invalid",
				reason: "invalid_signature",
			});
			changed.set(generationField, "0");
			changed.set("scope_id", "unrelated-scope");
			expect(verify({ pathWithQuery: `${path}?${changed}` })).toMatchObject({
				status: "invalid",
				reason: "invalid_signature",
			});
		},
	);

	it("authenticates a scoped push generation as part of the signed JSON body", () => {
		const expected = { ...admission, generation: 9 };
		const body = { scope_id: scopeId, ...legacySourceGenerationFields(scopeId, expected), ops: [] };
		const verify = signatureFixture("POST", "/v1/ops", Buffer.from(JSON.stringify(body)));
		expect(verify()).toEqual({ status: "valid", version: "v3" });
		expect(readLegacySourceBodyAdmission(scopeId, body)).toEqual(expected);
		for (const changed of [
			{ ...body, [generationField]: 10 },
			{ ...body, scope_id: "another" },
		]) {
			expect(verify({ bodyBytes: Buffer.from(JSON.stringify(changed)) })).toMatchObject({
				status: "invalid",
				reason: "invalid_signature",
			});
		}
	});
});

describe("scoped generation wire", () => {
	it("preserves v1 query bytes and payload shape when no source is admitted", () => {
		const v1 = new URLSearchParams({
			scope_id: scopeId,
			generation: "17",
			snapshot_id: "boundary-a",
		});
		const text = v1.toString();
		setLegacySourceGenerationQuery(v1);
		expect(v1.toString()).toBe(text);
		expect(legacySourceGenerationFields(scopeId)).toEqual({});
		expect(readLegacySourceQueryAdmission(scopeId, v1)).toBeUndefined();
		expect(readLegacySourceBodyAdmission(null, { ops: [] })).toBeUndefined();
		expect(legacySourceResponseMatches(undefined, null)).toBe(true);
	});

	it("does not decode generation with an absent, mismatched, duplicate, or local-only scope", () => {
		const query = new URLSearchParams({ scope_id: scopeId, [generationField]: "0" });
		const duplicate = new URLSearchParams(query);
		duplicate.append("scope_id", scopeId);
		const doubled = new URLSearchParams(query);
		doubled.append(generationField, "0");
		const unscoped = new URLSearchParams({ [generationField]: "0" });
		const local = new URLSearchParams({ scope_id: "local-default", [generationField]: "0" });
		for (const [expected, target] of [
			[null, query],
			["unrelated", query],
			[scopeId, duplicate],
			[scopeId, doubled],
			[scopeId, unscoped],
			["local-default", local],
		] as const) {
			expect(() => readLegacySourceQueryAdmission(expected, target)).toThrow(badGeneration);
		}
		for (const expected of [null, "unrelated"])
			expect(() =>
				readLegacySourceBodyAdmission(expected, { scope_id: scopeId, [generationField]: 0 }),
			).toThrow(badGeneration);
		expect(() => setLegacySourceGenerationQuery(duplicate, admission)).toThrow(badGeneration);
		expect(() => setLegacySourceGenerationQuery(unscoped, admission)).toThrow(badGeneration);
		expect(() => legacySourceGenerationFields("unrelated", admission)).toThrow(badGeneration);
	});

	it.each(["", "00", "+1", "-0", "1.0", "1e2", " 1", "1\n", "9007199254740992"])(
		"rejects noncanonical or unsafe query generation %j",
		(value) => {
			const query = new URLSearchParams({ scope_id: scopeId, [generationField]: value });
			expect(() => readLegacySourceQueryAdmission(scopeId, query)).toThrow(badGeneration);
		},
	);

	it.each([null, undefined, "0", false, -0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
		"rejects a present nonnumeric or invalid JSON generation %j",
		(value) => {
			expect(() =>
				readLegacySourceBodyAdmission(scopeId, { scope_id: scopeId, [generationField]: value }),
			).toThrow(badGeneration);
		},
	);

	it("shares parsing with receipt values and does not confuse zero with absence", () => {
		expect(parseLegacySourceGeneration(0)).toBe(0);
		expect(parseLegacySourceGeneration("0")).toBe(0);
		expect(parseLegacySourceGeneration(String(Number.MAX_SAFE_INTEGER))).toBe(
			Number.MAX_SAFE_INTEGER,
		);
		expect(parseLegacySourceGeneration(undefined)).toBeNull();
		expect(() => legacySourceGenerationFields(scopeId, { ...admission, generation: -1 })).toThrow(
			badGeneration,
		);
	});

	it("requires the admitted scope and numeric generation on success and reset responses", () => {
		const fields = legacySourceGenerationFields(scopeId, admission);
		const page = { scope_id: scopeId, generation: 17, ...fields, items: [] };
		expect(legacySourceResponseMatches(admission, page)).toBe(true);
		expect(legacySourceResponseMatches(admission, { ...page, reset_required: true })).toBe(true);
		for (const wrong of [
			null,
			{ ...page, scope_id: "another" },
			{ ...page, scope_id: undefined },
			{ ...page, [generationField]: undefined },
			{ ...page, [generationField]: "0" },
			{ ...page, [generationField]: -0 },
			{ ...page, [generationField]: 1 },
		])
			expect(legacySourceResponseMatches(admission, wrong)).toBe(false);
	});
});
