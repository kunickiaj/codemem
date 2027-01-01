/** The requests of an invited person's device, sent to a real coordinator app on SQLite. */
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	encodeCoordinatorAuthProof32,
	hashCoordinatorAuthProofBytes32,
} from "./coordinator-auth-proof.js";
import { prepare, TEAM_NAME } from "./coordinator-first-time-invitation-plan-test-harness.js";
import {
	personSignInApp,
	SIGN_IN_ORIGIN,
} from "./coordinator-person-invitation-app-test-harness.js";
import {
	cookieJar,
	finish,
	hiddenField,
	providerUrl,
	submit,
} from "./coordinator-person-invitation-claim-test-harness.js";
import { consenting } from "./coordinator-person-invitation-join-route-test-harness.js";
import { adminOf } from "./coordinator-person-invitation-review-test-harness.js";
import { PERSON_INVITATION_SEED } from "./coordinator-person-invitation-schema-test-harness.js";
import {
	type App,
	type Device,
	invite,
	newDevice,
} from "./coordinator-person-invitation-sign-in-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";
import {
	type PersonInvitationRequestOptions,
	personInvitationRequests,
} from "./person-invitation-requests.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

const fetchFrom = vi.hoisted(() => vi.fn());
vi.mock("./person-invitation-transport.js", () => ({ fetchFrom }));

const SERVED = { reviews: true, joins: true } as const;
const TOKEN = "t".repeat(43);
const dirs: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

/** A codemem store and key folder that hold this device. */
function installed({ id, publicKey, privateKey }: Device) {
	const dir = mkdtempSync(join(tmpdir(), "codemem-person-invitation-"));
	dirs.push(dir);
	const [dbPath, keysDir] = [join(dir, "device.sqlite"), join(dir, "keys")];
	mkdirSync(keysDir);
	const pem = privateKey.export({ type: "pkcs8", format: "pem" });
	writeFileSync(join(keysDir, "device.key"), pem, { mode: 0o600 });
	const db = new Database(dbPath);
	db.exec("CREATE TABLE sync_device(device_id TEXT, public_key TEXT, fingerprint TEXT)");
	const insert = db.prepare("INSERT INTO sync_device VALUES (?, ?, ?)");
	insert.run(id, publicKey, fingerprintPublicKey(publicKey));
	db.close();
	return { dbPath, keysDir };
}

const PUBLIC = { usedCoordinator: null, lookup: async () => ["93.184.216.34"] };

function requestsTo(
	fetch: typeof globalThis.fetch | undefined,
	{ device = newDevice("device-new"), token = TOKEN } = {},
	options: Partial<PersonInvitationRequestOptions> = {},
) {
	const link = { origin: SIGN_IN_ORIGIN, token };
	return personInvitationRequests(link, { ...installed(device), ...PUBLIC, fetch, ...options });
}
const through = (t: App) => ((url, init) => t.app.request(String(url), init)) as typeof fetch;

async function secret() {
	const bytes = new Uint8Array(randomBytes(32));
	const text = encodeCoordinatorAuthProof32(bytes);
	return { text, hash: await hashCoordinatorAuthProofBytes32(bytes) };
}

/** The browser's pages of the first sign-in. */
async function signInWith(t: App, signInId: string, startCode: string, claims: object) {
	const jar = cookieJar();
	const path = `${SIGN_IN_ORIGIN}/auth/person-invitations/start`;
	const query = { attempt_id: signInId, start_code: startCode };
	const page = await t.app.request(`${path}?${new URLSearchParams(query)}`);
	jar.apply(page);
	const text = await page.text();
	const [csrf, confirmation] = [hiddenField(text, "csrf"), hiddenField(text, "confirmation")];
	const { response } = await submit(t, jar, path, { ...query, csrf, confirmation });
	return finish(t, { jar, callbackUrl: await providerUrl(t, response) }, claims);
}

describe("an invited person's device", () => {
	it("starts the first sign-in, and learns that it waits", () =>
		withSqliteCoordinator(async (setup) => {
			for (const sql of PERSON_INVITATION_SEED) await setup.query(sql);
			const t = await personSignInApp(setup.storeFactory, SERVED);
			const { id, token } = await invite(t);
			const ask = await requestsTo(through(t), { token });
			expect(await ask.status()).toEqual({ kind: "sign_in_needed", tried: false });
			const signIn = async (claims: object) => {
				const { text, hash } = await secret();
				const started = await ask.startSignIn({ deviceName: "Laptop", browserStartHash: hash });
				if (started.kind !== "started") throw new Error(started.reason);
				return signInWith(t, started.signInId, text, claims);
			};
			await signIn({ email: "other@example.test" });
			expect(await ask.status()).toEqual({ kind: "sign_in_needed", tried: true });
			expect((await signIn({})).title).toBe("Waiting for approval");
			expect(await ask.status()).toEqual({
				kind: "waiting",
				coordinatorId: "coordinator",
				invitationId: id,
				expiresAt: expect.any(String),
			});
			const other = await requestsTo(through(t), { token, device: newDevice("device-other-new") });
			expect(await other.status()).toEqual({ kind: "failed", reason: "invitation_unavailable" });
		}));

	it("joins after the approval, and can repeat the last request", () =>
		withSqliteCoordinator(async (setup) => {
			const context = await prepare(setup);
			const t = await personSignInApp(setup.storeFactory, SERVED);
			const { token, claimant: device } = context;
			const ask = await requestsTo(through(t), { token, device });
			const [verifier, browser] = [await secret(), await secret()];
			const hashes = {
				runtimeVerifierHash: verifier.hash,
				browserStartHash: browser.hash,
				loopbackRedirect: "http://127.0.0.1:4567/codemem/auth/complete",
			};
			const approval = { coordinatorId: "coordinator", invitationId: context.id };
			expect(await ask.startJoin(approval, hashes)).toMatchObject({ kind: "failed" });
			const { shown, approve } = await adminOf(context, t);
			expect((await approve(await shown())).status).toBe(200);
			expect(await ask.status()).toMatchObject({ kind: "approved", ...approval });
			const started = await ask.startJoin(approval, hashes);
			if (started.kind !== "started") throw new Error(started.reason);
			const { attemptId } = started;
			const client = { startCode: browser.text };
			const { jar, text } = await consenting({ t }, { client, attemptId });
			const fields = { attempt_id: attemptId, csrf: hiddenField(text, "csrf") };
			const { response } = await submit(t, jar, `${SIGN_IN_ORIGIN}/auth/link/confirm`, fields);
			const completionSecret =
				/[?&;]completion=([A-Za-z0-9_-]{43})/u.exec(await response.text())?.[1] ?? "";
			const proof = { attemptId, runtimeVerifier: verifier.text, completionSecret };
			const joined = { kind: "joined", access: "all" };
			expect(await ask.join(approval, proof)).toEqual({ ...joined, teamName: TEAM_NAME });
			expect(await ask.join(approval, proof)).toEqual({ ...joined, teamName: null });
			expect(await ask.status()).toEqual({
				kind: "joined",
				groupId: "adopted",
				identityId: expect.any(String),
			});
		}));
});

describe("answers and addresses that can't be used", () => {
	const WAITING = {
		version: 1,
		status: "waiting",
		coordinator_id: "coordinator",
		invitation_id: "invitation",
		expires_at: "2026-01-01T00:00:00.000Z",
	};
	const answering = (body: unknown, status = 200) =>
		vi.fn<typeof fetch>(async () => Response.json(body, { status }));
	const statusFrom = async (fetch: typeof globalThis.fetch) => (await requestsTo(fetch)).status();

	it.each([
		["another version", { ...WAITING, version: 2 }],
		["an unknown state", { ...WAITING, status: "other" }],
		["no invitation", { ...WAITING, invitation_id: undefined }],
		["no coordinator", { ...WAITING, coordinator_id: undefined }],
		["a time that isn't one", { ...WAITING, expires_at: "soon" }],
		["a date that isn't one", { ...WAITING, expires_at: "2026-99-99T99:99:99.000Z" }],
		["a time in another form", { ...WAITING, expires_at: "2026-01-01T00:00:00Z" }],
		["a join without a person", { version: 1, status: "joined", group_id: "adopted" }],
		["a list", [WAITING]],
	])("takes nothing from %s", async (_name, body) => {
		expect((await statusFrom(answering(WAITING))).kind).toBe("waiting");
		expect(await statusFrom(answering(body))).toEqual({ kind: "failed", reason: "unknown" });
	});

	it.each([
		[404, { error: "invitation_unavailable" }, "invitation_unavailable"],
		[404, "404 Not Found", "unsupported"],
		[409, { error: "approval_needed" }, "approval_needed"],
		[409, { error: "sign_in_again" }, "sign_in_again"],
		[429, { error: "rate_limited" }, "try_again_later"],
		[503, { error: "printable-secret" }, "unknown"],
		[302, {}, "unknown"],
	])("names the refusal of a %i answer, and no text of it", async (status, body, reason) => {
		expect(await statusFrom(answering(body, status))).toEqual({ kind: "failed", reason });
	});

	it("passes on no Team name that could mislead", async () => {
		const joinWith = async (changes: object) => {
			const answer = { version: 1, result: "joined", team_name: "Design", access: "all" };
			const ask = await requestsTo(answering({ ...answer, ...changes }));
			const approval = { coordinatorId: "coordinator", invitationId: "invitation" };
			const [runtimeVerifier, completionSecret] = [(await secret()).text, (await secret()).text];
			return ask.join(approval, { attemptId: "attempt", runtimeVerifier, completionSecret });
		};
		expect(await joinWith({})).toEqual({ kind: "joined", teamName: "Design", access: "all" });
		expect(await joinWith({ result: "joined_but_ended" })).toEqual({ kind: "joined_but_ended" });
		for (const changes of [{ team_name: "De\u202esign" }, { team_name: 7 }, { access: "other" }])
			expect(await joinWith(changes)).toEqual({ kind: "failed", reason: "unknown" });
	});

	it("reports a lost answer", async () => {
		const lost = vi.fn<typeof fetch>(() => Promise.reject(new Error("printable-secret")));
		expect(await statusFrom(lost)).toEqual({ kind: "failed", reason: "unknown" });
	});

	it("sends nothing to a private address", async () => {
		const fetch = answering(WAITING);
		const ask = await requestsTo(fetch, {}, { lookup: async () => ["10.0.0.1"] });
		expect(await ask.status()).toEqual({ kind: "failed", reason: "address_refused" });
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each(["the person stops", "the time is up"])(
		"ends a name lookup that hangs when %s",
		async (reason) => {
			const [person, time] = [new AbortController(), new AbortController()];
			vi.spyOn(AbortSignal, "timeout").mockReturnValue(time.signal);
			const fetch = vi.fn();
			const lookup = () => {
				setTimeout(() => (reason === "the time is up" ? time : person).abort());
				return new Promise<never>(() => {});
			};
			const ask = await requestsTo(fetch, {}, { lookup, signal: person.signal });
			expect(await ask.status()).toEqual({ kind: "failed", reason: "unknown" });
			expect(fetch).not.toHaveBeenCalled();
		},
	);

	it("connects to the address that was checked, even when the name leads elsewhere by then", async () => {
		const lookup = vi.fn(async () => ["10.0.0.1"]).mockResolvedValueOnce(["93.184.216.34"]);
		fetchFrom.mockReturnValue(answering(WAITING));
		const ask = await requestsTo(undefined, {}, { lookup });
		expect((await ask.status()).kind).toBe("waiting");
		expect(fetchFrom.mock.calls).toEqual([[["93.184.216.34"]]]);
		expect(lookup).toHaveBeenCalledOnce();
		// The next request checks again.
		expect(await ask.status()).toEqual({ kind: "failed", reason: "address_refused" });
		expect(fetchFrom).toHaveBeenCalledOnce();
	});

	it("follows no redirect and sends no cookies", async () => {
		const fetch = answering(WAITING);
		await statusFrom(fetch);
		const [url, init] = fetch.mock.calls[0] ?? [];
		expect(url).toBe(`${SIGN_IN_ORIGIN}/v1/person-invitations/status`);
		expect(init).toMatchObject({ redirect: "manual", credentials: "omit" });
	});
});
