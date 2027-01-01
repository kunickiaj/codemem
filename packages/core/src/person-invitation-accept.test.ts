/** Accepting a Team invitation on a real store, against a real coordinator app on SQLite. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoordinatorJoinConfirmationRequiredError } from "./coordinator-actions.js";
import { prepare, TEAM_NAME } from "./coordinator-first-time-invitation-plan-test-harness.js";
import { cancel } from "./coordinator-first-time-invitation-review-test-harness.js";
import { keyHasManagedMark, markCoordinatorManaged } from "./coordinator-free-attestation.js";
import { coordinatorFreeOpen } from "./coordinator-free-lane.js";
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
	type Setup,
} from "./coordinator-person-invitation-sign-in-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { exportMemories } from "./export-import.js";
import { readOpenLocalIdentitySwitch } from "./local-identity-switch.js";
import {
	type InvitedDevice,
	invitedDevice,
	joinApprovedInvitation,
	openPersonInvitation,
	refreshInvitation,
	settleExpiredInvitation,
	startInvitationSignIn,
} from "./person-invitation-accept.js";
import {
	forgetAcceptedInvitation,
	InvitationReplacementRequiredError,
	listAcceptedInvitations,
	readOpenInvitation,
	updateAcceptedInvitation,
} from "./person-invitation-store.js";
import { MemoryStore } from "./store.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

/** Runs while the switch to the new person is recorded, and before the database has that person. */
const switchStep = vi.hoisted(() => vi.fn<(step: "recorded" | "applying") => void>());
vi.mock("./local-identity-switch.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./local-identity-switch.js")>();
	const recordLocalIdentitySwitch: typeof actual.recordLocalIdentitySwitch = (...args) => {
		actual.recordLocalIdentitySwitch(...args);
		switchStep("recorded");
	};
	const applyLocalIdentitySwitch: typeof actual.applyLocalIdentitySwitch = (...args) => {
		switchStep("applying");
		actual.applyLocalIdentitySwitch(...args);
	};
	return { ...actual, recordLocalIdentitySwitch, applyLocalIdentitySwitch };
});

// Keep the marks of this device's key out of OS key stores.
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

const SERVED = { reviews: true, joins: true } as const;
const CONFIRMED = { confirmCoordinatorJoin: true, replaceOpen: false };
const PERSON = "local-person";
const PAST = "2026-01-01T00:00:00.000Z";
const saved = { ...process.env };
const config = () => JSON.parse(readFileSync(process.env.CODEMEM_CONFIG as string, "utf8"));
const setConfig = (value: object) =>
	writeFileSync(process.env.CODEMEM_CONFIG as string, JSON.stringify(value));
let dir: string;
let store: MemoryStore | undefined;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-accept-invitation-"));
	process.env.CODEMEM_CONFIG = join(dir, "config.json");
	delete process.env.CODEMEM_ACTOR_ID;
	delete process.env.CODEMEM_DEVICE_ID;
	setConfig({ actor_id: PERSON, actor_display_name: "Robin", sync_device_name: "Laptop" });
});
afterEach(() => {
	switchStep.mockReset();
	store?.close();
	store = undefined;
	process.env = { ...saved };
	rmSync(dir, { recursive: true, force: true });
});

const through = (t: App) => ((url, init) => t.app.request(String(url), init)) as typeof fetch;

/** codemem as its store was just created: no key, no person and no settings. */
function justInstalled(fetch: typeof globalThis.fetch) {
	setConfig({});
	const keysDir = join(dir, "keys");
	store = new MemoryStore(join(dir, "device.sqlite"), { keysDir });
	return withOptions(store, keysDir, fetch);
}

/** codemem on this device, with its key, its person and a store. */
function installed({ id, publicKey, privateKey }: Device, fetch: typeof globalThis.fetch) {
	const [path, keysDir] = [join(dir, "device.sqlite"), join(dir, "keys")];
	mkdirSync(keysDir);
	const pem = privateKey.export({ type: "pkcs8", format: "pem" });
	writeFileSync(join(keysDir, "device.key"), pem, { mode: 0o600 });
	writeFileSync(join(keysDir, "device.key.pub"), publicKey);
	const first = new MemoryStore(path, { keysDir });
	first.db
		.prepare(
			"INSERT INTO sync_device (device_id, public_key, fingerprint, created_at) VALUES (?, ?, ?, ?)",
		)
		.run(id, publicKey, fingerprintPublicKey(publicKey), PAST);
	first.db
		.prepare(
			`INSERT INTO actors (actor_id, display_name, is_local, status, created_at, updated_at)
			 VALUES (?, 'Robin', 1, 'active', ?, ?)`,
		)
		.run(PERSON, PAST, PAST);
	first.close();
	store = new MemoryStore(path, { keysDir });
	return withOptions(store, keysDir, fetch);
}

function withOptions(store: MemoryStore, keysDir: string, fetch: typeof globalThis.fetch) {
	const configPath = process.env.CODEMEM_CONFIG as string;
	const lookup = async () => ["93.184.216.34"];
	return { store, keysDir, configPath, fetch, lookup } satisfies InvitedDevice;
}

/** Someone new signed in on this device, and waits. `joinAnswers` can lose what joining answers. */
async function waiting(setup: Setup, joinAnswers: (answer: Response) => Response = (a) => a) {
	const context = await prepare(setup);
	const t = await personSignInApp(setup.storeFactory, SERVED);
	const device = installed(context.claimant, async (url, init) => {
		const answer = await through(t)(url, init);
		return String(url).endsWith("/joins") ? joinAnswers(answer) : answer;
	});
	const link = { origin: SIGN_IN_ORIGIN, token: context.token };
	openPersonInvitation(link, device, CONFIRMED);
	const refresh = async () => {
		const open = readOpenInvitation(device.store.db);
		if (!open) throw new Error("No invitation is open");
		return refreshInvitation(open, device);
	};
	const approve = async () => {
		const admin = await adminOf(context, t);
		expect((await admin.approve(await admin.shown())).status).toBe(200);
		return (await refresh()).invitation;
	};
	return { context, t, device, refresh, approve };
}

/** The first sign-in in the browser. Gives the page that names this device. */
async function signIn(
	t: App,
	invitation: ReturnType<typeof openPersonInvitation>,
	device: InvitedDevice,
	claims: object,
) {
	const started = await startInvitationSignIn(invitation, device);
	if (started.kind !== "open_browser") throw new Error(started.reason);
	const jar = cookieJar();
	const page = await t.app.request(started.url);
	jar.apply(page);
	const text = await page.text();
	const [path, query] = started.url.split("?") as [string, string];
	const { response } = await submit(t, jar, path, {
		...Object.fromEntries(new URLSearchParams(query)),
		csrf: hiddenField(text, "csrf"),
		confirmation: hiddenField(text, "confirmation"),
	});
	await finish(t, { jar, callbackUrl: await providerUrl(t, response) }, claims);
	return text;
}

/** Confirms the second sign-in, and lets the browser send the result to this device. */
const confirming = (t: App) => async (url: string) => {
	const query = new URL(url).searchParams;
	const attemptId = String(query.get("attempt_id"));
	const client = { startCode: String(query.get("start_code")) };
	const { jar, text } = await consenting({ t }, { client, attemptId });
	const fields = { attempt_id: attemptId, csrf: hiddenField(text, "csrf") };
	const { response } = await submit(t, jar, `${SIGN_IN_ORIGIN}/auth/link/confirm`, fields);
	const page = (await response.text()).replaceAll("&amp;", "&");
	const target = /http:\/\/127\.0\.0\.1:\d+\/[^"'\s;<]*/u.exec(page)?.[0];
	// Not `fetch`, whose headers say that no person opened the page.
	const status = await new Promise((resolve, reject) => {
		get(String(target), (answer) => resolve(answer.resume().statusCode)).on("error", reject);
	});
	expect(status).toBe(200);
};

/** Nothing that leaves this device by other ways, or stays on it, holds the link or the Team. */
function expectNoSecret({ store: { db, dbPath } }: InvitedDevice, secrets: string[]) {
	const tables = db
		.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND sql NOT LIKE '%VIRTUAL%'")
		.pluck()
		.all() as string[];
	const rows = tables.map((name) => db.prepare(`SELECT * FROM "${name}"`).all());
	const all = JSON.stringify([rows, config(), exportMemories({ dbPath })]);
	for (const secret of secrets) expect(all).not.toContain(secret);
}

describe("accepting a Team invitation on this device", () => {
	it("goes from the link to waiting, and says when another account signed in", () =>
		withSqliteCoordinator(async (setup) => {
			for (const sql of PERSON_INVITATION_SEED) await setup.query(sql);
			const t = await personSignInApp(setup.storeFactory, SERVED);
			const { token } = await invite(t);
			const device = installed(newDevice("device-new"), through(t));
			const invitation = openPersonInvitation({ origin: SIGN_IN_ORIGIN, token }, device, CONFIRMED);
			const state = async () => (await refreshInvitation(invitation, device)).invitation.state;
			expect(await state()).toBe("sign_in_needed");
			const shown = await signIn(t, invitation, device, { email: "other@example.test" });
			expect(shown).toContain("Laptop");
			expect(shown).toContain(invitedDevice(device).shortKey);
			expect(await state()).toBe("wrong_account");
			await startInvitationSignIn(invitation, device);
			expect(listAcceptedInvitations(device.store.db)[0]?.state).toBe("sign_in_needed");
			await signIn(t, invitation, device, {});
			expect(await state()).toBe("waiting");
			expect(config()).not.toHaveProperty("sync_coordinator_url");
		}));

	it("gives a codemem that was just installed a key and a person, which join", () =>
		withSqliteCoordinator(async (setup) => {
			const context = await prepare(setup);
			await cancel(context);
			const t = await personSignInApp(setup.storeFactory, SERVED);
			const { id, token } = await invite(t);
			const device = justInstalled(through(t));
			const invitation = openPersonInvitation({ origin: SIGN_IN_ORIGIN, token }, device, CONFIRMED);
			await signIn(t, invitation, device, { sub: "subject-new" });
			const waits = (await refreshInvitation(invitation, device)).invitation;
			expect(waits).toMatchObject({ state: "waiting", invitationId: id });
			const admin = await adminOf({ ...context, id }, t);
			expect((await admin.approve(await admin.shown())).status).toBe(200);
			const approved = (await refreshInvitation(invitation, device)).invitation;
			const result = await joinApprovedInvitation(approved, device, confirming(t));
			expect(result).toMatchObject({ kind: "joined", progress: { problem: null } });
			expect(config()).toMatchObject({
				actor_id: device.store.actorId,
				sync_coordinator_group: "adopted",
			});
		}));

	it("joins after the approval and sets this device up", () =>
		withSqliteCoordinator(async (setup) => {
			const { t, context, device, refresh, approve } = await waiting(setup);
			expect((await refresh()).invitation.state).toBe("waiting");
			const approved = await approve();
			expect(approved.state).toBe("approved");
			// Until now, nothing about this device has changed.
			expect(config()).not.toHaveProperty("sync_coordinator_url");
			expect(keyHasManagedMark(device.store.db, device)).toBe(false);
			expect(await joinApprovedInvitation(approved, device, confirming(t))).toEqual({
				kind: "joined",
				teamName: TEAM_NAME,
				access: "all",
				progress: {
					invitation: expect.objectContaining({ state: "joined", token: null }),
					problem: null,
				},
			});
			const [own] = await context.sql(
				`SELECT identity_id FROM enrolled_devices WHERE device_id = '${context.claimant.id}'`,
			);
			expect(own?.identity_id).not.toBe(PERSON);
			expect(device.store.actorId).toBe(own?.identity_id);
			expect(config()).toMatchObject({
				actor_id: own?.identity_id,
				sync_coordinator_url: SIGN_IN_ORIGIN,
				sync_coordinator_group: "adopted",
				sync_enabled: true,
			});
			expect(keyHasManagedMark(device.store.db, device)).toBe(true);
			expectNoSecret(device, [context.token, TEAM_NAME]);
		}));

	it(
		"learns that it joined although every answer got lost",
		() =>
			withSqliteCoordinator(async (setup) => {
				const lost = vi.fn(() => Response.json({}, { status: 503 }));
				const { t, device, approve } = await waiting(setup, lost);
				const approved = await approve();
				const result = await joinApprovedInvitation(approved, device, confirming(t));
				const progress = { invitation: { state: "joined" }, problem: null };
				expect(result).toMatchObject({ kind: "joined", teamName: null, access: null, progress });
				expect(lost).toHaveBeenCalledTimes(3);
			}),
		30_000,
	);
});

describe("joining after the person gave the invitation up", () => {
	it("leaves this device alone when its person gave up while the answer was on its way", () =>
		withSqliteCoordinator(async (setup) => {
			const { t, device, approve } = await waiting(setup);
			const approved = await approve();
			const before = config();
			const fetch: typeof globalThis.fetch = async (url, init) => {
				const answer = await device.fetch(url, init);
				if (String(url).endsWith("/status"))
					forgetAcceptedInvitation(device.store.db, approved.key);
				return answer;
			};
			const result = await joinApprovedInvitation(approved, { ...device, fetch }, confirming(t));
			expect(result).toMatchObject({ kind: "joined", progress: { problem: null } });
			expect(listAcceptedInvitations(device.store.db)).toEqual([]);
			expect([config(), device.store.actorId]).toEqual([before, PERSON]);
		}));

	it("leaves this device alone when another process removes the invitation before the setup", () =>
		withSqliteCoordinator(async (setup) => {
			const { t, device, approve } = await waiting(setup);
			const approved = await approve();
			const before = config();
			let answered = false;
			const racing: InvitedDevice = {
				...device,
				fetch: async (url, init) => {
					const answer = await device.fetch(url, init);
					answered = String(url).endsWith("/status");
					return answer;
				},
				// The setup reads it first, after the last look at the invitation.
				get configPath() {
					if (answered) forgetAcceptedInvitation(device.store.db, approved.key);
					return device.configPath;
				},
			};
			const result = await joinApprovedInvitation(approved, racing, confirming(t));
			expect(result).toMatchObject({ kind: "joined", progress: { problem: null } });
			expect([config(), device.store.actorId]).toEqual([before, PERSON]);
		}));

	it("doesn't join when the person removed the invitation while the browser was open", () =>
		withSqliteCoordinator(async (setup) => {
			const { t, context, device, approve } = await waiting(setup);
			const approved = await approve();
			const result = await joinApprovedInvitation(approved, device, async (url) => {
				await confirming(t)(url);
				forgetAcceptedInvitation(device.store.db, approved.key);
			});
			expect(result).toEqual({ kind: "failed", reason: "sign_in_again" });
			const enrolled = `SELECT 1 FROM enrolled_devices WHERE device_id = '${context.claimant.id}'`;
			expect(await context.sql(enrolled)).toEqual([]);
		}));

	it("doesn't repeat the join after the person removed the invitation", () =>
		withSqliteCoordinator(async (setup) => {
			const lost = vi.fn(() => {
				forgetAcceptedInvitation(device.store.db, approved.key);
				return Response.json({}, { status: 503 });
			});
			const { t, device, approve } = await waiting(setup, lost);
			const approved = await approve();
			const before = config();
			await joinApprovedInvitation(approved, device, confirming(t));
			expect(lost).toHaveBeenCalledOnce();
			expect([config(), device.store.actorId]).toEqual([before, PERSON]);
		}));
});

describe("joining when something goes wrong", () => {
	it("records that its key joins a coordinator before a request can add the key", () =>
		withSqliteCoordinator(async (setup) => {
			const marked: unknown[] = [];
			const { t, device, approve } = await waiting(setup, (answer) => {
				marked.push(keyHasManagedMark(device.store.db, device));
				return answer;
			});
			const approved = await approve();
			expect(keyHasManagedMark(device.store.db, device)).toBe(false);
			await joinApprovedInvitation(approved, device, confirming(t));
			expect(marked).toEqual([true]);
		}));

	it("saves no answer that arrives after its request was cancelled", async () => {
		const controller = new AbortController();
		const answers = [
			{ version: 1, sign_in_id: "sign-in-a" },
			{ version: 1, status: "sign_in_needed", sign_in_tried: false },
		];
		const fetch = vi.fn<typeof globalThis.fetch>(async () => {
			const answer = Response.json(answers.shift());
			controller.abort();
			return answer;
		});
		const installation = installed(newDevice("device-new"), fetch);
		const link = { origin: SIGN_IN_ORIGIN, token: "t".repeat(43) };
		const { db } = installation.store;
		const { key } = openPersonInvitation(link, installation, CONFIRMED);
		const shown = updateAcceptedInvitation(db, key, { state: "wrong_account" });
		if (!shown) throw new Error("not open");
		const cancelled = { ...installation, signal: controller.signal };
		expect((await startInvitationSignIn(shown, cancelled)).kind).toBe("failed");
		expect(listAcceptedInvitations(db)).toEqual([shown]);
	});

	it("sends no first sign-in from a device that can't join", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () => {
			expect(keyHasManagedMark(device.store.db, device)).toBe(true);
			return Response.json({ version: 1, sign_in_id: "sign-in-a" });
		});
		const device = installed(newDevice("device-new"), fetch);
		const link = { origin: SIGN_IN_ORIGIN, token: "t".repeat(43) };
		const invitation = openPersonInvitation(link, device, CONFIRMED);
		const before = config();
		setConfig({ ...before, sync_coordinator_url: "https://another.example.test" });
		const refused = { kind: "failed", reason: "device_not_ready" };
		expect(await startInvitationSignIn(invitation, device)).toEqual(refused);
		expect(keyHasManagedMark(device.store.db, device)).toBe(false);
		expect(fetch).not.toHaveBeenCalled();
		setConfig(before);
		expect((await startInvitationSignIn(invitation, device)).kind).toBe("open_browser");
		expect(fetch).toHaveBeenCalledOnce();
	});

	it("finishes the setup later when something on this device was in the way", () =>
		withSqliteCoordinator(async (setup) => {
			const another = { sync_coordinator_url: "https://another.example.test" };
			const { t, device, refresh, approve } = await waiting(setup, (answer) => {
				setConfig({ ...config(), ...another });
				return answer;
			});
			const approved = await approve();
			const before = config();
			const result = await joinApprovedInvitation(approved, device, confirming(t));
			expect(result).toMatchObject({ kind: "joined", progress: { problem: "setup_failed" } });
			expect([config(), device.store.actorId]).toEqual([{ ...before, ...another }, PERSON]);
			expect(readOpenInvitation(device.store.db)?.state).toBe("approved");
			const { sync_coordinator_url: _, ...repaired } = config();
			setConfig(repaired);
			expect(await refresh()).toMatchObject({ invitation: { state: "joined" }, problem: null });
			expect(config()).toMatchObject({ sync_coordinator_url: SIGN_IN_ORIGIN });
		}));

	it("stops when the browser can't be opened, and can start again", () =>
		withSqliteCoordinator(async (setup) => {
			const { t, device, approve } = await waiting(setup);
			const approved = await approve();
			const broken = () => Promise.reject(new Error("no browser"));
			expect(await joinApprovedInvitation(approved, device, broken)).toEqual({
				kind: "browser_stopped",
			});
			expect(await joinApprovedInvitation(approved, device, confirming(t))).toMatchObject({
				kind: "joined",
			});
		}));
});

describe("another coordinator during the setup", () => {
	const ANOTHER = { origin: "https://another.example.test", token: "u".repeat(43) };

	/** The config changes after the last look at it, and the coordinator has already added the person. */
	async function failedSetup(setup: Setup) {
		const all = await waiting(setup);
		const approved = await all.approve();
		const before = config();
		const changed = { ...before, sync_coordinator_url: ANOTHER.origin };
		switchStep.mockImplementationOnce(() => setConfig(changed));
		const result = await joinApprovedInvitation(approved, all.device, confirming(all.t));
		expect(result).toMatchObject({ kind: "joined", progress: { problem: "setup_failed" } });
		const { store } = all.device;
		expect([config(), store.actorId]).toEqual([changed, PERSON]);
		expect(readOpenLocalIdentitySwitch(store.db)).toBeNull();
		return { ...all, before, changed };
	}

	it("changes nothing, and the next try with the first coordinator brings its person", () =>
		withSqliteCoordinator(async (setup) => {
			const { device, refresh, before } = await failedSetup(setup);
			expect((await refresh()).problem).toBe("setup_failed");
			setConfig(before);
			expect(await refresh()).toMatchObject({ invitation: { state: "joined" }, problem: null });
			expect(device.store.actorId).not.toBe(PERSON);
			const { actor_id: person, sync_coordinator_url: coordinator } = config();
			expect([person, coordinator]).toEqual([device.store.actorId, SIGN_IN_ORIGIN]);
		}));

	it("changes nothing, and the other coordinator gets the person from before", () =>
		withSqliteCoordinator(async (setup) => {
			const { device, changed } = await failedSetup(setup);
			const other = openPersonInvitation(ANOTHER, device, { ...CONFIRMED, replaceOpen: true });
			expect(other.state).toBe("sign_in_needed");
			expect([config(), device.store.actorId]).toEqual([changed, PERSON]);
		}));

	it("names the coordinator before the person changes", () =>
		withSqliteCoordinator(async (setup) => {
			const { t, device, approve } = await waiting(setup);
			const approved = await approve();
			const named: unknown[] = [];
			switchStep.mockImplementation(
				(step) => void named.push([step, config().sync_coordinator_url]),
			);
			await joinApprovedInvitation(approved, device, confirming(t));
			expect(named).toEqual([
				["recorded", undefined],
				["applying", SIGN_IN_ORIGIN],
			]);
		}));
});

describe("an invitation that ended", () => {
	const DAY = 86_400_000;
	const start = Date.now();
	/** Every invitation here lasts an hour. */
	const later = (ms: number) => vi.useFakeTimers({ toFake: ["Date"], now: start + ms });
	afterEach(() => vi.useRealTimers());
	const states = ({ store: { db } }: InvitedDevice) =>
		listAcceptedInvitations(db).map(({ state, token }) => [state, token]);

	it("is cancelled when the coordinator takes it away", () =>
		withSqliteCoordinator(async (setup) => {
			const { context, device, refresh } = await waiting(setup);
			await refresh();
			await cancel(context);
			expect((await refresh()).invitation.state).toBe("cancelled");
			expectNoSecret(device, [context.token]);
		}));

	it("goes on when its link is opened again after the clock of the device was wrong", () =>
		withSqliteCoordinator(async (setup) => {
			const { context, device, refresh } = await waiting(setup);
			const before = (await refresh()).invitation;
			const now = () => Date.now() + 10 * 60_000;
			const refused = await refreshInvitation(before, { ...device, now });
			expect(refused.invitation.state).toBe("cancelled");
			const link = { origin: SIGN_IN_ORIGIN, token: context.token };
			const again = openPersonInvitation(link, device, { ...CONFIRMED, replaceOpen: false });
			expect(again.state).toBe("sign_in_needed");
			const { state, invitationId } = (await refresh()).invitation;
			expect([state, invitationId]).toEqual(["waiting", before.invitationId]);
		}));

	it("is cleared at the next start once it expired", () =>
		withSqliteCoordinator(async (setup) => {
			const all = await waiting(setup);
			await all.refresh();
			const unasked = vi.fn<typeof globalThis.fetch>();
			await settleExpiredInvitation({ ...all.device, fetch: unasked });
			expect(unasked).not.toHaveBeenCalled();
			expect(states(all.device)).toEqual([["waiting", all.context.token]]);
			later(DAY);
			await settleExpiredInvitation(all.device);
			expect(states(all.device)).toEqual([["expired", null]]);
		}));

	it("keeps an expired link for 30 days while nobody answers", () =>
		withSqliteCoordinator(async (setup) => {
			const all = await waiting(setup);
			await all.refresh();
			const fetch = vi.fn(() => Promise.reject(new Error("offline")));
			const offline = (days: number) => {
				later(days * DAY);
				return settleExpiredInvitation({ ...all.device, fetch });
			};
			await offline(29);
			expect(fetch).toHaveBeenCalledOnce();
			expect(states(all.device)).toEqual([["waiting", all.context.token]]);
			await offline(31);
			expect(states(all.device)).toEqual([]);
		}));

	it("still sets this device up when its person joined before the end", () =>
		withSqliteCoordinator(async (setup) => {
			const all = await waiting(setup, () => Response.json({}, { status: 409 }));
			const approved = await all.approve();
			const offline = { ...all.device };
			const send = all.device.fetch;
			offline.fetch = (async (url, init) => {
				const answer = await send(url, init);
				return String(url).endsWith("/status") ? Response.json({}, { status: 503 }) : answer;
			}) as typeof fetch;
			const result = await joinApprovedInvitation(approved, offline, confirming(all.t));
			expect(result).toEqual({ kind: "failed", reason: "unknown" });
			later(DAY);
			await settleExpiredInvitation(all.device);
			expect(states(all.device)).toEqual([["joined", null]]);
			expect(config()).toMatchObject({ sync_coordinator_group: "adopted" });
		}));
});

describe("opening an invitation link", () => {
	const LINK = { origin: "https://coordinator.example.test", token: "a".repeat(43) };
	const OTHER = { ...LINK, token: "b".repeat(43) };
	const fetch = vi.fn<typeof globalThis.fetch>();
	const open =
		(device: InvitedDevice, link = LINK, answers = {}) =>
		() =>
			openPersonInvitation(link, device, { ...CONFIRMED, ...answers });

	it("saves nothing until the person confirmed what joining takes away", () => {
		const device = installed(newDevice("device-new"), fetch);
		const unconfirmed = { confirmCoordinatorJoin: false };
		expect(open(device, LINK, unconfirmed)).toThrow(CoordinatorJoinConfirmationRequiredError);
		expect(listAcceptedInvitations(device.store.db)).toEqual([]);
		expect(open(device)().state).toBe("sign_in_needed");
		// The same link isn't asked about twice, and another one is.
		expect(open(device, LINK, unconfirmed)().state).toBe("sign_in_needed");
		const other = { ...LINK, token: "u".repeat(43) };
		expect(open(device, other, unconfirmed)).toThrow(CoordinatorJoinConfirmationRequiredError);
		expect(keyHasManagedMark(device.store.db, device)).toBe(false);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("leaves a new codemem as it was when the person doesn't confirm", () => {
		const device = justInstalled(fetch);
		const unconfirmed = { confirmCoordinatorJoin: false };
		expect(open(device, LINK, unconfirmed)).toThrow(CoordinatorJoinConfirmationRequiredError);
		const tables = ["sync_device", "actors", "accepted_person_invitations"];
		const rows = tables.map((name) => device.store.db.prepare(`SELECT 1 FROM ${name}`).all());
		expect(rows).toEqual([[], [], []]);
		expect([existsSync(device.keysDir), config()]).toEqual([false, {}]);
	});

	it("keeps sync without a coordinator when the person removes the invitation before signing in", () => {
		const device = installed(newDevice("device-new"), fetch);
		const before = config();
		const isOpen = () =>
			coordinatorFreeOpen(device.store.db, {
				config: readCoordinatorSyncConfig(config()),
				attestation: device,
			});
		expect(isOpen()).toBe(true);
		const { key } = open(device)();
		expect(isOpen()).toBe(true);
		forgetAcceptedInvitation(device.store.db, key);
		expect([isOpen(), keyHasManagedMark(device.store.db, device)]).toEqual([true, false]);
		expect([config(), device.store.actorId]).toEqual([before, PERSON]);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("asks nobody to confirm whose key already belongs to a coordinator", () => {
		const device = installed(newDevice("device-new"), fetch);
		markCoordinatorManaged(device.store.db, device);
		expect(open(device, LINK, { confirmCoordinatorJoin: false })().state).toBe("sign_in_needed");
	});

	it("asks before another link replaces the first", () => {
		const device = installed(newDevice("device-new"), fetch);
		const first = open(device)();
		expect(open(device)()).toEqual(first);
		expect(open(device, OTHER)).toThrow(InvitationReplacementRequiredError);
		expect(open(device, OTHER, { replaceOpen: true })().token).toBe(OTHER.token);
		expect(listAcceptedInvitations(device.store.db)).toHaveLength(1);
	});

	it("refuses a link of another coordinator than the one in use", () => {
		const device = installed(newDevice("device-new"), fetch);
		setConfig({ ...config(), sync_coordinator_url: "https://another.example.test" });
		expect(open(device)).toThrow("already enrolled with coordinator");
		setConfig({ ...config(), sync_coordinator_url: LINK.origin });
		expect(open(device)().state).toBe("sign_in_needed");
	});

	it("refuses a link when another process chose a coordinator since the first check", () => {
		const device = installed(newDevice("device-new"), fetch);
		let reads = 0;
		const racing: InvitedDevice = {
			...device,
			get configPath() {
				reads += 1;
				if (reads === 2) setConfig({ sync_coordinator_url: "https://another.example.test" });
				return device.configPath;
			},
		};
		expect(open(racing)).toThrow("already enrolled with coordinator");
		expect(listAcceptedInvitations(device.store.db)).toEqual([]);
	});

	it("refuses while the environment fixes this device's person", () => {
		const device = installed(newDevice("device-new"), fetch);
		process.env.CODEMEM_ACTOR_ID = "someone";
		expect(open(device)).toThrow("local_identity_override_set");
	});
});
