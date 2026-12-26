import { expect, vi } from "vitest";
import { createCoordinatorApp } from "./coordinator-api.js";
import type { Store } from "./coordinator-auth-store-test-fixtures.js";
import {
	CANONICAL_PUBLIC_KEY,
	EXPECTED_KEY_ID,
} from "./coordinator-ed25519-key-id-test-fixtures.js";
import { UNRELATED_PUBLIC_KEY } from "./coordinator-enrollment-revocation-test-harness.js";
import { changeEnrollmentKey } from "./coordinator-enrollment-test-fixtures.js";
import type {
	contractHarness,
	GrantFixture,
} from "./coordinator-identity-group-grant-test-harness.js";
import {
	headers,
	memberId,
	pathFor,
	revoke,
	scopeApiNowMs,
	seed,
} from "./coordinator-scope-authorization-api-test-harness.js";
import { createInMemoryRequestRateLimiter } from "./request-rate-limit.js";
import { verifySignature } from "./sync-auth.js";

type Test = ReturnType<typeof contractHarness>;
const NONCE = "bound-refusal-nonce";
const UNAUTHENTICATED_LIMIT = 3;

const catalogPath = (f: GrantFixture) => `/v1/scopes?group_id=${f.review.groupId}`;
const viewPath = (f: GrantFixture) => `/v1/group-view?group_id=${f.review.groupId}`;
const ROUTES = { catalog: catalogPath, members: (f: GrantFixture) => pathFor(f), view: viewPath };

/** `duringCheck` runs once, after the first signature check has passed or failed. */
function fixtureApp(f: GrantFixture, duringCheck?: () => Promise<unknown>) {
	let pending = duringCheck;
	let failure: unknown;
	const verifier = vi.fn(async (input: Parameters<typeof verifySignature>[0]) => {
		const valid = verifySignature({ ...input, bodyBytes: Buffer.from(input.bodyBytes) });
		const change = pending;
		pending = undefined;
		// The code under test answers an error with the plain refusal, so report it from `read`.
		await change?.().catch((error: unknown) => {
			failure = error;
		});
		return valid;
	});
	const app = createCoordinatorApp({
		storeFactory: () => f.store,
		runtime: { now: () => new Date(scopeApiNowMs).toISOString(), adminSecret: () => "unused" },
		requestVerifier: (input) => verifier({ ...input, bodyBytes: Buffer.from(input.bodyBytes) }),
		requestRateLimit: {
			limiter: createInMemoryRequestRateLimiter({ now: () => scopeApiNowMs }),
			unauthenticatedReadLimit: UNAUTHENTICATED_LIMIT,
		},
	});
	const read = async (path: string, changed: Record<string, string> = {}) => {
		const response = await app.request(path, {
			headers: { ...headers(f, path, NONCE), ...changed },
		});
		if (failure) throw failure;
		return {
			status: response.status,
			body: await response.json(),
			headers: Object.fromEntries(response.headers),
		};
	};
	const head = (path: string) =>
		app.request(path, { method: "HEAD", headers: headers(f, path, NONCE) });
	return { read, head, verifier };
}

const groupId = (f: GrantFixture) => f.review.groupId;
const disable = (f: GrantFixture) => f.store.setDeviceEnabled(groupId(f), memberId(f), false);
const enable = (f: GrantFixture) => f.store.setDeviceEnabled(groupId(f), memberId(f), true);
const remove = (f: GrantFixture) => f.store.removeDevice(groupId(f), memberId(f));
const useKey = (f: GrantFixture, publicKey: string) =>
	changeEnrollmentKey(f.exec, { publicKey, fingerprint: null }, "device_id = ?", memberId(f));
const lift = (f: GrantFixture) =>
	f.exec(
		`UPDATE coordinator_device_removals SET lifted_at = ?, lifted_by_invite_id = 'fixture-invite'
		 WHERE group_id = ? AND device_id = ?`,
		new Date(scopeApiNowMs).toISOString(),
		groupId(f),
		memberId(f),
	);
const enroll = (f: GrantFixture) =>
	f.store.enrollDevice(groupId(f), {
		deviceId: memberId(f),
		publicKey: CANONICAL_PUBLIC_KEY,
		fingerprint: f.review.fingerprint,
	});

const bound = (f: GrantFixture, error: string) => ({
	error,
	request_nonce: NONCE,
	group_id: groupId(f),
	device_id: memberId(f),
	key_id: EXPECTED_KEY_ID,
});

/** Each way a device is refused, with the error that the refusal carries. */
const REFUSED: Record<string, { error: string; arrange: (f: GrantFixture) => Promise<unknown> }> = {
	disabled: { error: "device_disabled", arrange: disable },
	removed: { error: "device_removed", arrange: remove },
	blocked: { error: "device_revoked", arrange: (f) => revoke(f, "requester") },
	"blocked and removed": {
		error: "device_revoked",
		arrange: async (f) => {
			await revoke(f, "requester");
			await remove(f);
		},
	},
};

export function registerBoundRefusals(test: Test) {
	registerBoundAnswers(test);
	registerFailedChecks(test);
	registerChangesDuringTheCheck(test);
	registerPlainAnswers(test);
	registerThrottling(test);
	registerUnsignedRequests(test);
	registerDeviceLimit(test);
}

function registerBoundAnswers(test: Test) {
	test.for(
		Object.keys(REFUSED).flatMap((name) =>
			(["catalog", "members", "view"] as const).map((route) => [name, route] as const),
		),
	)(
		"a %s device's %s request gets a refusal that names it",
		async ([name, route], { fixture: f }) => {
			await seed(f);
			const { error, arrange } = REFUSED[name] as (typeof REFUSED)[string];
			await arrange(f);

			const answer = await fixtureApp(f).read(ROUTES[route](f));

			expect(answer).toMatchObject({ status: 403, headers: { "cache-control": "no-store" } });
			expect(answer.body).toEqual(bound(f, error));
		},
	);

	test("the key ID doesn't depend on how the stored key is written", async ({ fixture: f }) => {
		await seed(f);
		await useKey(f, `${CANONICAL_PUBLIC_KEY} laptop`);
		await disable(f);
		expect((await fixtureApp(f).read(catalogPath(f))).body).toEqual(bound(f, "device_disabled"));
	});

	test("a device that is disabled after its signature was checked gets one too", async ({
		fixture: f,
	}) => {
		await seed(f);
		const { read } = fixtureApp(f, () => disable(f));
		expect((await read(catalogPath(f))).body).toEqual(bound(f, "device_disabled"));
	});
}

function registerFailedChecks(test: Test) {
	const badSignature = { "X-Opencode-Signature": `v2:${Buffer.alloc(64).toString("base64")}` };
	test.for([
		["disabled", "another signature", badSignature, 403, "device_disabled"],
		["disabled", "another nonce", { "X-Opencode-Nonce": "other" }, 403, "device_disabled"],
		["removed", "another signature", badSignature, 401, "unknown_device"],
		["removed", "another nonce", { "X-Opencode-Nonce": "other" }, 401, "unknown_device"],
	] as const)(
		"a %s device with %s gets the plain refusal",
		async ([name, , changed, status, error], { fixture: f }) => {
			await seed(f);
			await REFUSED[name]?.arrange(f);
			const answer = await fixtureApp(f).read(catalogPath(f), changed);
			expect(answer).toMatchObject({ status, body: { error } });
			expect(answer.body).toEqual({ error });
		},
	);

	test("a signature for another path gets the plain refusal", async ({ fixture: f }) => {
		await seed(f);
		await disable(f);
		const signedElsewhere = headers(f, pathFor(f), NONCE);
		const answer = await fixtureApp(f).read(catalogPath(f), signedElsewhere);
		expect(answer).toMatchObject({ status: 403 });
		expect(answer.body).toEqual({ error: "device_disabled" });
	});

	test("a verifier that fails leaves the plain refusal", async ({ fixture: f }) => {
		await seed(f);
		await disable(f);
		const { read, verifier } = fixtureApp(f);
		verifier.mockRejectedValue(new Error("private verifier diagnostic"));
		const answer = await read(catalogPath(f));
		expect(answer.status).toBe(403);
		expect(answer.body).toEqual({ error: "device_disabled" });
	});

	test.for(["disabled", "blocked"])(
		"a failed second read of a %s device leaves the plain refusal",
		async (name, { fixture: f }) => {
			await seed(f);
			const { arrange, error } = REFUSED[name] as (typeof REFUSED)[string];
			await arrange(f);
			const { read } = fixtureApp(f, async () => {
				vi.spyOn(f.store, "getEnrollment").mockRejectedValue(new Error("private SQL diagnostic"));
			});
			const answer = await read(catalogPath(f));
			expect(answer.status).toBe(403);
			expect(answer.body).toEqual({ error });
		},
	);

	test("a stored key without a key ID gets the plain refusal", async ({ fixture: f }) => {
		await seed(f);
		await useKey(f, "opaque-fixture-key");
		await disable(f);
		const { read, verifier } = fixtureApp(f);
		verifier.mockResolvedValue(true);
		expect((await read(catalogPath(f))).body).toEqual({ error: "device_disabled" });
	});
}

type Change = {
	before: (f: GrantFixture) => Promise<unknown>;
	during: (f: GrantFixture) => Promise<unknown>;
	status: number;
	error: string;
};
/** What another request changes while the signature of the first is being checked. */
const CHANGES: Record<string, Change> = {
	"a disabled device is enabled": {
		before: disable,
		during: enable,
		status: 403,
		error: "device_disabled",
	},
	"a disabled device is removed": {
		before: disable,
		during: remove,
		status: 403,
		error: "device_disabled",
	},
	"a disabled device gets another key": {
		before: disable,
		during: (f) => useKey(f, UNRELATED_PUBLIC_KEY),
		status: 403,
		error: "device_disabled",
	},
	"a removal is lifted": {
		before: remove,
		during: lift,
		status: 401,
		error: "unknown_device",
	},
	"a removal is lifted and the device enrolls again": {
		before: remove,
		during: async (f) => {
			await lift(f);
			await enroll(f);
		},
		status: 401,
		error: "unknown_device",
	},
};

function registerChangesDuringTheCheck(test: Test) {
	test.for(Object.keys(CHANGES))(
		"the refusal stays plain when %s during the check",
		async (name, { fixture: f }) => {
			await seed(f);
			const { before, during, status, error } = CHANGES[name] as Change;
			await before(f);
			const { read, verifier } = fixtureApp(f, () => during(f));
			const answer = await read(catalogPath(f));
			expect(verifier).toHaveBeenCalledTimes(1);
			expect(answer.status).toBe(status);
			expect(answer.body).toEqual({ error });
		},
	);

	test("the refusal stays plain when a blocked device is removed after admission", async ({
		fixture: f,
	}) => {
		await seed(f);
		await revoke(f, "requester");
		const admit = f.store.recordAuthorizedNonce.bind(f.store);
		vi.spyOn(f.store, "recordAuthorizedNonce").mockImplementation(async (input) => {
			const admission = await admit(input);
			await remove(f);
			return admission;
		});
		expect((await fixtureApp(f).read(catalogPath(f))).body).toEqual({ error: "device_revoked" });
	});

	test("a device that is disabled again during the check is still refused", async ({
		fixture: f,
	}) => {
		await seed(f);
		await disable(f);
		const { read } = fixtureApp(f, async () => {
			await enable(f);
			await disable(f);
		});
		expect((await read(catalogPath(f))).body).toEqual(bound(f, "device_disabled"));
	});
}

function registerPlainAnswers(test: Test) {
	test("a device that was never enrolled gets the same answer with or without a valid signature", async ({
		fixture: f,
	}) => {
		await seed(f);
		await f.store.enrollDevice(groupId(f), {
			deviceId: `${memberId(f)}-other`,
			publicKey: UNRELATED_PUBLIC_KEY,
			fingerprint: f.review.fingerprint,
		});
		const stranger = { "X-Opencode-Device": `${memberId(f)}-stranger` };
		const { read, verifier } = fixtureApp(f);
		const signed = await read(catalogPath(f), stranger);
		const unsigned = await read(catalogPath(f), { ...stranger, "X-Opencode-Signature": "v2:none" });
		expect(signed.status).toBe(401);
		expect(signed.body).toEqual({ error: "unknown_device" });
		expect(unsigned).toEqual(signed);
		expect(verifier).not.toHaveBeenCalled();
	});

	test.for(["disabled", "removed", "blocked"])(
		"other signed routes keep the plain refusal for a %s device",
		async (name, { fixture: f }) => {
			await seed(f);
			const { arrange, error } = REFUSED[name] as (typeof REFUSED)[string];
			await arrange(f);
			for (const route of ["/v1/peers", "/v1/relay/info"]) {
				const answer = await fixtureApp(f).read(`${route}?group_id=${groupId(f)}`);
				expect(answer.status).toBe(403);
				expect(answer.body).toEqual({ error });
			}
		},
	);

	test("a missing membership, an archived group and a repeated nonce stay plain", async ({
		fixture: f,
	}) => {
		await seed(f);
		const { read } = fixtureApp(f);
		expect((await read(catalogPath(f))).status).toBe(200);
		expect((await read(catalogPath(f))).body).toEqual({ error: "nonce_replay" });
		await f.exec("DELETE FROM coordinator_scope_memberships WHERE device_id = ?", memberId(f));
		const memberRead = await read(pathFor(f), headers(f, pathFor(f), "second-nonce"));
		expect(memberRead.body).toEqual({ error: "scope_membership_required" });
		await f.store.archiveGroup(groupId(f));
		const archived = await read(catalogPath(f), headers(f, catalogPath(f), "third-nonce"));
		expect(archived.body).toEqual({ error: "group_archived" });
	});

	test("a repeated nonce stays plain when the device is disabled right after", async ({
		fixture: f,
	}) => {
		await seed(f);
		const { read } = fixtureApp(f);
		expect((await read(catalogPath(f))).status).toBe(200);
		const admit = f.store.recordAuthorizedNonce.bind(f.store);
		vi.spyOn(f.store, "recordAuthorizedNonce").mockImplementation(async (input) => {
			const admission = await admit(input);
			await disable(f);
			return admission;
		});
		expect((await read(catalogPath(f))).body).toEqual({ error: "nonce_replay" });
	});
}

const countReads = (store: Store) => vi.spyOn(store, "getEnrollment");

function registerThrottling(test: Test) {
	test("signed requests over the device's limit count against the limit of the path", async ({
		fixture: f,
	}) => {
		await seed(f);
		await disable(f);
		const { read, verifier } = fixtureApp(f);
		const reads = countReads(f.store);
		const requests = UNAUTHENTICATED_LIMIT * 2 + 1;
		const answers = [];
		for (let n = 0; n < requests; n += 1) answers.push(await read(catalogPath(f)));
		expect(answers.map(({ status }) => status)).toEqual([
			...Array(UNAUTHENTICATED_LIMIT * 2).fill(403),
			429,
		]);
		expect(answers.map(({ body }) => JSON.stringify(body).includes("request_nonce"))).toEqual([
			...Array(UNAUTHENTICATED_LIMIT).fill(true),
			...Array(UNAUTHENTICATED_LIMIT + 1).fill(false),
		]);
		// The signature of an enabled device is also checked before any limit. Only requests
		// within the device's limit cause a second read.
		expect(verifier).toHaveBeenCalledTimes(requests);
		expect(reads).toHaveBeenCalledTimes(requests + UNAUTHENTICATED_LIMIT);
	});

	test("a wrong signature costs one verification and no second read", async ({ fixture: f }) => {
		await seed(f);
		await disable(f);
		const { read, verifier } = fixtureApp(f);
		const reads = countReads(f.store);
		await read(catalogPath(f), { "X-Opencode-Nonce": "other" });
		expect(verifier).toHaveBeenCalledTimes(1);
		expect(reads).toHaveBeenCalledTimes(1);
	});

	test("a refused request doesn't store its nonce", async ({ fixture: f }) => {
		await seed(f);
		await disable(f);
		const admit = vi.spyOn(f.store, "recordAuthorizedNonce");
		const { read } = fixtureApp(f);
		const first = await read(catalogPath(f));
		expect(await read(catalogPath(f))).toEqual(first);
		expect(admit).not.toHaveBeenCalled();
	});
}

function registerUnsignedRequests(test: Test) {
	const wrongNonce = { "X-Opencode-Nonce": "other" };
	const cases = Object.keys(REFUSED).flatMap((name) =>
		(["catalog", "members", "view"] as const).map((route) => [name, route] as const),
	);
	test.for(cases)(
		"requests that a %s device didn't sign don't use up its limits on the %s route",
		async ([name, route], { fixture: f }) => {
			await seed(f);
			const { error, arrange } = REFUSED[name] as (typeof REFUSED)[string];
			await arrange(f);
			const { read } = fixtureApp(f);
			const path = ROUTES[route](f);
			const statuses: number[] = [];
			for (const device of [memberId(f), memberId(f, "peer"), `${memberId(f)}-stranger`])
				for (let n = 0; n < UNAUTHENTICATED_LIMIT; n += 1)
					statuses.push((await read(path, { ...wrongNonce, "X-Opencode-Device": device })).status);
			// The limit of the path still applies to them.
			expect(statuses.filter((status) => status !== 429)).toHaveLength(UNAUTHENTICATED_LIMIT);

			for (let n = 0; n < UNAUTHENTICATED_LIMIT; n += 1)
				expect((await read(path)).body).toEqual(bound(f, error));
			expect((await read(path)).status).toBe(429);
		},
	);

	test("an unsigned request for a disabled device never causes a second read", async ({
		fixture: f,
	}) => {
		await seed(f);
		await disable(f);
		const { read } = fixtureApp(f);
		const reads = countReads(f.store);
		const requests = UNAUTHENTICATED_LIMIT + 2;
		for (let n = 0; n < requests; n += 1) await read(catalogPath(f), wrongNonce);
		expect(reads).toHaveBeenCalledTimes(requests);
	});
}

function registerDeviceLimit(test: Test) {
	test("asking for many Spaces doesn't get a disabled device more checks", async ({
		fixture: f,
	}) => {
		await seed(f);
		await disable(f);
		const { read, verifier } = fixtureApp(f);
		const reads = countReads(f.store);
		const requests = UNAUTHENTICATED_LIMIT + 4;
		const answers = [];
		for (let n = 0; n < requests; n += 1) answers.push(await read(pathFor(f, `absent-${n}`)));
		expect(answers.map(({ status }) => status)).toEqual(Array(requests).fill(403));
		expect(answers.map(({ body }) => body)).toEqual([
			...Array(UNAUTHENTICATED_LIMIT).fill(bound(f, "device_disabled")),
			...Array(requests - UNAUTHENTICATED_LIMIT).fill({ error: "device_disabled" }),
		]);
		expect(answers.at(-1)?.headers).not.toHaveProperty("retry-after");
		expect(verifier).toHaveBeenCalledTimes(requests);
		expect(reads).toHaveBeenCalledTimes(requests + UNAUTHENTICATED_LIMIT);
	});

	test("unsigned requests for Spaces don't use up the catalogue's checks", async ({
		fixture: f,
	}) => {
		await seed(f);
		await disable(f);
		const { read } = fixtureApp(f);
		for (let n = 0; n < UNAUTHENTICATED_LIMIT + 1; n += 1)
			await read(pathFor(f, `absent-${n}`), { "X-Opencode-Nonce": "other" });
		expect((await read(catalogPath(f))).body).toEqual(bound(f, "device_disabled"));
	});

	test("the group view has its own checks", async ({ fixture: f }) => {
		await seed(f);
		await disable(f);
		const { read } = fixtureApp(f);
		for (let n = 0; n < UNAUTHENTICATED_LIMIT + 1; n += 1) {
			await read(pathFor(f, `absent-${n}`));
			await read(catalogPath(f));
		}
		expect((await read(viewPath(f))).body).toEqual(bound(f, "device_disabled"));
	});

	test("a HEAD request causes no check", async ({ fixture: f }) => {
		await seed(f);
		await disable(f);
		const { head, verifier } = fixtureApp(f);
		expect((await head(catalogPath(f))).status).toBe(403);
		expect(verifier).not.toHaveBeenCalled();
	});

	test("one device's refused requests don't use up another device's checks", async ({
		fixture: f,
	}) => {
		await seed(f);
		const peer = memberId(f, "peer");
		await disable(f);
		await f.store.setDeviceEnabled(groupId(f), peer, false);
		const { read } = fixtureApp(f);
		for (let n = 0; n < UNAUTHENTICATED_LIMIT + 1; n += 1) await read(pathFor(f, `absent-${n}`));
		const answer = await read(pathFor(f), { "X-Opencode-Device": peer });
		// Both use the same key, and the signature doesn't cover the device ID. The refusal
		// names the device whose record was checked.
		expect(answer.body).toEqual({ ...bound(f, "device_disabled"), device_id: peer });
	});
}
