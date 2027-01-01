/** Accepting a Team invitation in the Viewer, against a coordinator that answers as it's told. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TeamInvitationService } from "../account/team-invitation.js";
import { createApp } from "../index.js";
import { TEAM_INVITATION_PATH } from "./account-team-invitation.js";

// Keep device keys out of OS key stores; config writes still need file-metadata tools.
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return {
		...actual,
		execFileSync: vi.fn((command: string, ...rest: unknown[]) => {
			if (command === "security" || command === "secret-tool")
				throw new Error("external key stores forbidden");
			return Reflect.apply(actual.execFileSync, actual, [command, ...rest]);
		}),
	};
});

const ORIGIN = "http://127.0.0.1:7441";
const COORDINATOR = "https://coordinator.example.test";
const TOKEN = "t".repeat(43);
const LINK = `${COORDINATOR}/person-invitations/v1#${TOKEN}`;
const OTHER = `${COORDINATOR}/person-invitations/v1#${"u".repeat(43)}`;
const APPROVED = {
	status: "approved",
	coordinator_id: "coordinator",
	invitation_id: "invitation",
	expires_at: "2099-01-01T00:00:00.000Z",
};
const JOINED = { status: "joined", group_id: "group-a", identity_id: "identity-a" };
const ATTEMPT = `invite-link:${"a".repeat(64)}`;
const saved = { ...process.env };
let dir: string;
let close: () => Promise<void>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-viewer-invitation-"));
	process.env.CODEMEM_CONFIG = join(dir, "config.json");
	delete process.env.CODEMEM_ACTOR_ID;
	delete process.env.CODEMEM_DEVICE_ID;
	writeFileSync(process.env.CODEMEM_CONFIG, JSON.stringify({ sync_device_name: "Laptop" }));
	close = async () => {};
});
afterEach(async () => {
	await close();
	process.env = { ...saved };
	rmSync(dir, { recursive: true, force: true });
});

const config = () => readFileSync(String(process.env.CODEMEM_CONFIG), "utf8");

type Json = Record<string, unknown>;
/** A function decides when and what the coordinator answers. */
type Answer = Json | (() => Json | undefined | Promise<Json | undefined>);

const SYNCS = { syncEnabled: true, syncCoordinatorUrl: COORDINATOR };

async function viewer({ serves = true, started = SYNCS } = {}) {
	const keysDir = join(dir, "keys");
	const store = new MemoryStore(join(dir, "local.sqlite"), { keysDir });
	const sent: Array<[string, Json]> = [];
	/** What the coordinator answers, by the last part of the path. */
	const answers: Record<string, Answer> = {
		status: { status: "sign_in_needed", sign_in_tried: false },
	};
	const fetch = (async (url, init) => {
		const name = String(url).split("/").at(-1) ?? "";
		sent.push([name, JSON.parse(String(init?.body))]);
		const planned = answers[name];
		const answer = typeof planned === "function" ? await planned() : planned;
		if (!answer) return Response.json({}, { status: 503 });
		return Response.json({ version: 1, ...answer }, { status: Number(answer.http ?? 200) });
	}) as typeof globalThis.fetch;
	const lookup = async () => ["93.184.216.34"];
	const service = new TeamInvitationService(
		{ store, keysDir, configPath: process.env.CODEMEM_CONFIG, fetch, lookup },
		started,
	);
	close = async () => {
		await service.close();
		store.close();
	};
	const app = createApp({
		storeFactory: () => store,
		accountLink: {
			getListenerAddress: () => ({ host: "127.0.0.1", port: 7441 }),
			teamInvitation: serves ? service : undefined,
		},
	});
	const local = { Host: "127.0.0.1:7441", Origin: ORIGIN, "Content-Type": "application/json" };
	const session = await app.request(`${ORIGIN}/api/account/session`, { headers: local });
	const { csrfToken } = (await session.json()) as { csrfToken: string };
	const headers: Record<string, string> = { ...local, "X-Codemem-Account-Csrf": csrfToken };
	const bodies: string[] = [];
	const call = async (action?: string, body?: Json, changes: Record<string, string> = {}) => {
		const response = await app.request(
			`${ORIGIN}${TEAM_INVITATION_PATH}${action ? `/${action}` : ""}`,
			{
				method: action ? "POST" : "GET",
				headers: { ...headers, ...changes },
				...(action ? { body: JSON.stringify(body) } : {}),
			},
		);
		bodies.push(await response.clone().text());
		return { status: response.status, body: (await response.json().catch(() => ({}))) as Json };
	};
	const opened = async () => {
		const { body } = await call("open", { link: LINK, confirmCoordinatorJoin: true });
		return String((body.invitation as Json).key);
	};
	const count = (name: string) => sent.filter(([path]) => path === name).length;
	/** An invitation that an admin approved, so that the next sign-in is the second. */
	const approved = async () => {
		const key = await opened();
		answers.status = APPROVED;
		await call("refresh", { key });
		answers["join-sign-ins"] = { attempt_id: ATTEMPT, expires_at_ms: Date.now() + 60_000 };
		return key;
	};
	/** What the browser does once the person confirmed the second sign-in. */
	const confirm = async () => {
		const start = sent.filter(([name]) => name === "join-sign-ins").at(-1)?.[1];
		const completion = Buffer.alloc(32, 9).toString("base64url");
		const query = new URLSearchParams({ attempt_id: ATTEMPT, completion });
		expect(await deliver(`${start?.loopback_redirect}?${query}`)).toBe(200);
		await vi.waitFor(async () => expect((await call()).body.joining).toBe(false));
	};
	return { store, sent, answers, call, opened, approved, confirm, count, bodies, service };
}

const deliver = (url: string) =>
	new Promise((resolve, reject) => {
		get(url, (answer) => resolve(answer.resume().statusCode)).on("error", reject);
	});

describe("the Viewer's requests for a Team invitation", () => {
	it("needs the local session, and isn't there while invitation links are off", async () => {
		const { call } = await viewer();
		expect(await call("open", { link: LINK }, { "X-Codemem-Account-Csrf": "x" })).toMatchObject({
			status: 403,
		});
		expect(
			await call("open", { link: LINK }, { Origin: "https://evil.example.test" }),
		).toMatchObject({ status: 403 });
		await close();
		const off = await viewer({ serves: false });
		expect(await off.call()).toMatchObject({ status: 404 });
		close = async () => off.store.close();
	});

	it("asks the person before it opens a link, and contacts nobody", async () => {
		const { call, sent } = await viewer();
		expect(await call()).toEqual({
			status: 200,
			body: {
				version: 1,
				device: null,
				invitation: null,
				problem: null,
				joining: false,
				joined: null,
				restartNeeded: false,
			},
		});
		expect(await call("open", { link: LINK })).toMatchObject({
			status: 200,
			body: {
				question: "join_coordinator",
				detail: expect.stringContaining("even if nobody approves you"),
				pairedDevices: [],
			},
		});
		const yes = { confirmCoordinatorJoin: true };
		const first = await call("open", { link: LINK, ...yes });
		expect(first.body).toMatchObject({
			device: { name: "Laptop", shortKey: expect.stringMatching(/^SHA256:/u) },
			invitation: { coordinator: COORDINATOR, state: "sign_in_needed", expiresAt: null },
		});
		expect(await call("open", { link: LINK, ...yes })).toEqual(first);
		expect(await call("open", { link: OTHER, ...yes })).toEqual({
			status: 200,
			body: { question: "replace_open" },
		});
		const second = await call("open", { link: OTHER, ...yes, replaceOpen: true });
		expect(second.body.invitation).not.toEqual(first.body.invitation);
		expect(sent).toEqual([]);
	});

	it.each([
		["no link", {}],
		["another address", { link: "https://coordinator.example.test/" }],
		["plain http", { link: LINK.replace("https", "http") }],
		["another field", { link: LINK, force: true }],
	])("refuses %s", async (_name, body) => {
		const { call } = await viewer();
		expect(await call("open", body)).toEqual({
			status: 400,
			body: { error: "account_invalid_request" },
		});
	});
});

describe("a Team invitation that the Viewer follows", () => {
	it("starts the first sign-in and follows the invitation", async () => {
		const { call, opened, answers, sent } = await viewer();
		const key = await opened();
		expect((await call("sign-in", { key })).body).toMatchObject({ view: { problem: "unknown" } });
		answers["sign-ins"] = { sign_in_id: "sign-in-a" };
		const { body } = await call("sign-in", { key });
		expect(String(body.url)).toMatch(
			/^https:\/\/coordinator\.example\.test\/auth\/person-invitations\/start\?attempt_id=sign-in-a&start_code=/u,
		);
		answers.status = { ...APPROVED, status: "waiting" };
		expect((await call("refresh", { key })).body).toMatchObject({
			invitation: { state: "waiting", expiresAt: APPROVED.expires_at },
			problem: null,
		});
		delete answers.status;
		expect((await call("refresh", { key })).body).toMatchObject({
			invitation: { state: "waiting" },
			problem: "unknown",
		});
		expect(sent.every(([, request]) => typeof request.signature === "string")).toBe(true);
	});

	it.each([
		["sync was off", { ...SYNCS, syncEnabled: false }],
		["it had no coordinator, so relay isn't set up", { ...SYNCS, syncCoordinatorUrl: "" }],
	])("asks for a restart after joining when %s at the start", async (_name, started) => {
		const { call, opened, answers } = await viewer({ started });
		const key = await opened();
		expect((await call()).body).toMatchObject({ restartNeeded: false });
		answers.status = JOINED;
		expect((await call("refresh", { key })).body).toMatchObject({
			invitation: { state: "joined" },
			restartNeeded: true,
		});
	});

	it("starts over when the person opens a link again that couldn't be used", async () => {
		const { call, opened, answers, bodies } = await viewer();
		const key = await opened();
		answers.status = { http: 404, error: "invitation_unavailable" };
		expect((await call("refresh", { key })).body.invitation).toMatchObject({
			state: "unavailable",
		});
		expect((await call("open", { link: LINK })).body.invitation).toMatchObject({
			key,
			state: "sign_in_needed",
		});
		answers.status = { ...APPROVED, status: "waiting" };
		expect((await call("refresh", { key })).body.invitation).toMatchObject({ state: "waiting" });
		await call("forget", { key });
		expect(bodies.join("")).not.toContain(TOKEN);
	});

	it("joins with the second sign-in and sets this device up", async () => {
		const { call, approved, confirm, answers, store, bodies } = await viewer();
		const key = await approved();
		answers.joins = { result: "joined", team_name: "Design", access: "some" };
		const { body } = await call("sign-in", { key });
		expect(String(body.url)).toContain(`${COORDINATOR}/auth/link/start?`);
		expect((await call()).body).toMatchObject({ joining: true, joined: null });
		answers.status = JOINED;
		await confirm();
		expect((await call()).body).toMatchObject({
			invitation: { state: "joined" },
			joined: { teamName: "Design", access: "some" },
			restartNeeded: false,
		});
		expect(store.actorId).toBe("identity-a");
		expect(JSON.parse(readFileSync(String(process.env.CODEMEM_CONFIG), "utf8"))).toMatchObject({
			actor_id: "identity-a",
			sync_coordinator_url: COORDINATOR,
			sync_coordinator_group: "group-a",
		});
		expect(bodies.join("")).not.toContain(TOKEN);
		expect(bodies.join("")).not.toMatch(/identity-a|group-a/u);
		// The invitation is over, so there is nothing left to sign in for.
		expect(await call("sign-in", { key })).toEqual({
			status: 409,
			body: { error: "team_invitation_changed" },
		});
	});

	it("stops the second sign-in when the person gives the invitation up", async () => {
		const { call, approved } = await viewer();
		const key = await approved();
		await call("sign-in", { key });
		expect((await call("forget", { key })).body).toMatchObject({ invitation: null });
		await vi.waitFor(async () => expect((await call()).body.joining).toBe(false));
		expect((await call()).body).toMatchObject({ invitation: null, problem: null });
		for (const action of ["refresh", "sign-in"])
			expect(await call(action, { key })).toMatchObject({ status: 409 });
	});
});

const CHANGED = { status: 409, body: { error: "team_invitation_changed" } };

/** Answers `first` only when the test says so, and then `later`. */
const held = (first: Json, later: Json) => {
	let release = () => {};
	const wait = new Promise<Json>((resolve) => {
		release = () => resolve(first);
	});
	let isFirst = true;
	const answer = () => {
		if (!isFirst) return later;
		isFirst = false;
		return wait;
	};
	return { answer, release: () => release() };
};

describe("late answers about a Team invitation", () => {
	it("lets a late answer about the first sign-in change nothing in a link that was opened again", async () => {
		const { call, opened, answers, count } = await viewer();
		const key = await opened();
		const start = held({ sign_in_id: "sign-in-a" }, {});
		answers["sign-ins"] = start.answer;
		const late = call("sign-in", { key });
		await vi.waitFor(() => expect(count("sign-ins")).toBe(1));
		await call("forget", { key });
		await opened();
		answers.status = { ...APPROVED, status: "waiting" };
		await call("refresh", { key });
		start.release();
		expect(await late).toEqual(CHANGED);
		expect((await call()).body.invitation).toMatchObject({ state: "waiting" });
	});

	it("lets a late status answer change nothing once the person signs in again", async () => {
		const { call, opened, answers, count } = await viewer();
		const key = await opened();
		const wrong = { status: "sign_in_needed", sign_in_tried: true };
		const status = held(wrong, { ...wrong, sign_in_tried: false });
		answers.status = status.answer;
		answers["sign-ins"] = { sign_in_id: "sign-in-a" };
		const late = call("refresh", { key });
		await vi.waitFor(() => expect(count("status")).toBe(1));
		expect((await call("sign-in", { key })).body).toHaveProperty("url");
		status.release();
		expect((await late).body.invitation).toMatchObject({ state: "sign_in_needed" });
		expect((await call()).body).toMatchObject({
			invitation: { state: "sign_in_needed" },
			problem: null,
		});
	});
});

describe("the question about an expired Team invitation at the start", () => {
	afterEach(() => vi.useRealTimers());

	/** A device that starts after its invitation expired, and waits for the answer about it. */
	async function starting() {
		const all = await viewer();
		const key = await all.opened();
		all.answers.status = { ...APPROVED, status: "waiting" };
		await all.call("refresh", { key });
		vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(APPROVED.expires_at) + 1 });
		const status = held(JOINED, { status: "sign_in_needed", sign_in_tried: false });
		all.answers.status = status.answer;
		const settled = all.service.settleExpired();
		await vi.waitFor(() => expect(all.count("status")).toBe(2));
		const answer = () => {
			status.release();
			return settled;
		};
		return { ...all, key, answer };
	}

	it("sets the device up when its person joined before the end", async () => {
		const { answer, call, store } = await starting();
		await answer();
		expect((await call()).body.invitation).toMatchObject({ state: "joined" });
		expect(store.actorId).toBe("identity-a");
	});

	it.each([
		["forgets the link and opens it again", "forget"],
		["signs in again", "sign-in"],
	])("changes nothing once the person %s", async (_name, action) => {
		const { answer, call, opened, key, answers, store } = await starting();
		const before = { config: config(), person: store.actorId };
		answers["sign-ins"] = { sign_in_id: "sign-in-a" };
		answers["join-sign-ins"] = { attempt_id: ATTEMPT, expires_at_ms: Date.now() + 60_000 };
		await call(action, { key });
		expect(await opened()).toBe(key);

		await answer();

		expect((await call()).body.invitation).toMatchObject({ state: "sign_in_needed" });
		expect({ config: config(), person: store.actorId }).toEqual(before);
	});

	it("is the same question as the page's, when that one asks meanwhile", async () => {
		const { answer, call, count, key } = await starting();
		const page = call("refresh", { key });
		await answer();
		expect((await page).body.invitation).toMatchObject({ state: "joined" });
		expect(count("status")).toBe(2);
	});
});

describe("requests about a Team invitation that overlap", () => {
	it("starts no sign-in for an invitation that the person removed meanwhile", async () => {
		const { call, approved, count } = await viewer();
		const key = await approved();
		await call("sign-in", { key });
		const again = call("sign-in", { key });
		const removed = call("forget", { key });
		expect([await again, (await removed).body.invitation]).toEqual([CHANGED, null]);
		expect(count("join-sign-ins")).toBe(1);
		expect((await call()).body).toMatchObject({ joining: false, problem: null });
	});

	it("keeps only the newest of several sign-ins", async () => {
		const { call, approved, count } = await viewer();
		const key = await approved();
		await call("sign-in", { key });
		const [older, newer] = await Promise.all([call("sign-in", { key }), call("sign-in", { key })]);
		expect(older.body).toHaveProperty("view");
		expect(newer.body).toHaveProperty("url");
		expect(count("join-sign-ins")).toBe(2);
		expect((await call()).body).toMatchObject({ joining: true, problem: null });
	});

	it("starts none once the Viewer stops, and ends the open one", async () => {
		const { call, approved, count, service } = await viewer();
		const key = await approved();
		await call("sign-in", { key });
		const waiting = call("sign-in", { key });
		await service.close();
		expect((await waiting).body).toHaveProperty("view");
		expect((await call("sign-in", { key })).body).toHaveProperty("view");
		expect(count("join-sign-ins")).toBe(1);
		expect((await call()).body.joining).toBe(false);
	});

	it("ends a sign-in also when this device's key can't be read by then", async () => {
		const { call, approved, service, store } = await viewer();
		await call("sign-in", { key: await approved() });
		store.db.exec("DELETE FROM sync_device");
		await service.close();
		expect((await call()).status).toBe(500);
	});

	it("asks the coordinator once for checks at the same time", async () => {
		const { call, opened, answers, count } = await viewer();
		const key = await opened();
		answers.status = { ...APPROVED, status: "waiting" };
		await Promise.all([call("refresh", { key }), call("refresh", { key })]);
		expect(count("status")).toBe(1);
		await call("refresh", { key });
		expect(count("status")).toBe(2);
	});

	it("says nothing about an invitation that another one replaced", async () => {
		const { call, opened, answers, count } = await viewer();
		const key = await opened();
		let answer: () => void = () => {};
		answers.status = () =>
			new Promise((resolve) => {
				answer = () => resolve(undefined);
			});
		const late = call("refresh", { key });
		await vi.waitFor(() => expect(count("status")).toBe(1));
		const yes = { confirmCoordinatorJoin: true, replaceOpen: true };
		const other = await call("open", { link: OTHER, ...yes });
		answer();
		expect(await late).toEqual(CHANGED);
		expect(await call()).toEqual(other);
	});

	it("names the Team only once this device is set up", async () => {
		const { call, approved, confirm, answers } = await viewer();
		const key = await approved();
		const configPath = String(process.env.CODEMEM_CONFIG);
		const before = readFileSync(configPath, "utf8");
		answers.joins = () => {
			writeFileSync(configPath, '{"sync_coordinator_url":"https://another.example.test"}');
			return { result: "joined", team_name: "Design", access: "all" };
		};
		await call("sign-in", { key });
		answers.status = JOINED;
		await confirm();
		expect((await call()).body).toMatchObject({ problem: "setup_failed", joined: null });
		writeFileSync(configPath, before);
		expect((await call("refresh", { key })).body).toMatchObject({
			problem: null,
			joined: { teamName: "Design" },
		});
	});
});
