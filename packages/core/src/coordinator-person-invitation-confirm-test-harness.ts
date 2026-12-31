/** What a recipient confirms about the device, on both coordinator stores, before any claim. */
import { expect } from "vitest";
import { formatShortKeyFingerprint } from "./coordinator-auth-key-fingerprint.js";
import {
	personSignInApp,
	SIGN_IN_ORIGIN,
} from "./coordinator-person-invitation-app-test-harness.js";
import {
	cookieJar,
	finish,
	hiddenField,
	REFUSED,
	toProvider,
	WAITING,
} from "./coordinator-person-invitation-claim-test-harness.js";
import { readClaimedPersonDevice } from "./coordinator-person-invitation-device.js";
import { PERSON_INVITATION_SEED } from "./coordinator-person-invitation-schema-test-harness.js";
import {
	type App,
	admin,
	type Device,
	deviceStart,
	invite,
	newDevice,
	row,
	type Setup,
} from "./coordinator-person-invitation-sign-in-test-harness.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

const PATH = `${SIGN_IN_ORIGIN}/auth/person-invitations/start`;
const SIGN_INS = "coordinator_person_invitation_sign_ins";
const WAITING_COPY =
	"An admin needs to approve you. Until then, this device doesn't get the memories this invitation shares.";

const shortKey = (device: Device) =>
	formatShortKeyFingerprint(fingerprintPublicKey(device.publicKey));

const signInRow = async ({ query }: Setup, id: string) =>
	(await query(`SELECT * FROM ${SIGN_INS} WHERE sign_in_id = '${id}'`))[0];

/** A started sign-in and its confirmation page, with a way to post the page's own form. */
async function openPage(t: App, token: string, device: Device, name = "Laptop") {
	t.client.id += 1;
	const started = await deviceStart(t, token, device, {
		signed: { deviceDisplayName: name },
		body: { device_display_name: name },
	});
	expect(started.status).toBe(200);
	const signInId = String(started.answer.sign_in_id);
	const url = `${PATH}?${new URLSearchParams({ attempt_id: signInId, start_code: started.code })}`;
	const jar = cookieJar();
	const page = await t.app.request(url);
	jar.apply(page);
	const body = await page.text();
	const fields: Record<string, string> = { attempt_id: signInId, start_code: started.code };
	for (const field of ["csrf", "confirmation"]) fields[field] = hiddenField(body, field);
	const post = (values: Record<string, string>) =>
		t.app.request(PATH, {
			method: "POST",
			headers: {
				origin: SIGN_IN_ORIGIN,
				cookie: jar.header(),
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams(values).toString(),
		});
	return { signInId, url, page, body, fields, post };
}

async function checkPage(setup: Setup, t: App) {
	const { id, token } = await invite(t);
	const device = newDevice("device-page");
	const shown = await openPage(t, token, device);
	expect(shown.page.status).toBe(200);
	expect(shown.body).toContain("<dt>Device name</dt><dd><bdi>Laptop</bdi></dd>");
	expect(shown.body).toContain(`<dt>Device key</dt><dd><code>${shortKey(device)}</code></dd>`);
	const warning =
		"Only continue if you started this in codemem on <bdi>Laptop</bdi> and the key matches.</p><p>If not, close this page.";
	const button = '<button type="submit">Confirm device and continue</button>';
	expect(shown.body).toContain(warning);
	expect(shown.body).toContain(button);
	expect(shown.body.indexOf(warning)).toBeLessThan(shown.body.indexOf(button));
	expect(shown.body).not.toContain("<script");
	expect(shown.page.headers.get("content-security-policy")).not.toContain("script-src");
	for (const hidden of [
		"person@example.test",
		"team-adopted",
		id,
		token,
		fingerprintPublicKey(device.publicKey),
		device.publicKey,
	])
		expect(shown.body).not.toContain(hidden);
	// Looking changes nothing.
	expect(await signInRow(setup, shown.signInId)).toMatchObject({ state: "started" });
	expect(await row(setup.query, id)).toMatchObject({ state: "invited", claim_subject: null });
}

/** The page of the release before this one posted no confirmation, and posted by itself. */
async function checkConfirmationRequired(setup: Setup, t: App) {
	const { token } = await invite(t);
	const first = await openPage(t, token, newDevice("device-required"));
	const other = await openPage(t, token, newDevice("device-other"));
	const { confirmation: _, ...old } = first.fields;
	for (const values of [
		old,
		{ ...first.fields, confirmation: other.fields.confirmation ?? "" },
		{ ...first.fields, confirmation: "0".repeat(64) },
		{ ...first.fields, device_display_name: "Another" },
	]) {
		expect((await first.post(values)).status).toBe(403);
		expect(await signInRow(setup, first.signInId)).toMatchObject({ state: "started" });
	}
	expect((await first.post(first.fields)).status).toBe(200);
	const bound = await signInRow(setup, first.signInId);
	expect(bound).toMatchObject({ state: "pending" });
	expect((await first.post(first.fields)).status).toBe(403);
	expect(await signInRow(setup, first.signInId)).toEqual(bound);
}

async function checkHostileName(t: App) {
	const { token } = await invite(t);
	const name = `<img src=x onerror=alert(1)>"'&</bdi>`;
	const shown = await openPage(t, token, newDevice("device-hostile"), name);
	const escaped = "<bdi>&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;&lt;/bdi&gt;</bdi>";
	expect(shown.body).toContain(
		`Only continue if you started this in codemem on ${escaped} and the key matches.`,
	);
	expect(shown.body).not.toContain("<img");
	const unnamed = await openPage(t, token, newDevice("device-unnamed"), "");
	expect(unnamed.body).toContain("<bdi>Unnamed device</bdi>");
}

/** A page that can't be used says nothing about the device. */
async function checkUnusablePage(setup: Setup, t: App) {
	const { token } = await invite(t);
	const shown = await openPage(t, token, newDevice("device-gone"), "Secret name");
	const wrongCode = new URL(shown.url);
	const code = wrongCode.searchParams.get("start_code") ?? "";
	wrongCode.searchParams.set("start_code", `${code.startsWith("A") ? "B" : "A"}${code.slice(1)}`);
	const changed = await personSignInApp(setup.storeFactory, { revision: "b".repeat(64) });
	const responses = [await t.app.request(wrongCode.href), await changed.app.request(shown.url)];
	await setup.query("UPDATE groups SET archived_at = 'then' WHERE group_id = 'adopted'");
	responses.push(await t.app.request(shown.url));
	await setup.query("UPDATE groups SET archived_at = NULL WHERE group_id = 'adopted'");
	await setup.query(
		`UPDATE ${SIGN_INS} SET expires_at_ms = created_at_ms + 1 WHERE sign_in_id = '${shown.signInId}'`,
	);
	responses.push(await t.app.request(shown.url));
	for (const response of responses) {
		expect(response.status).toBe(403);
		expect(await response.text()).not.toContain("Secret name");
		expect(response.headers.getSetCookie()).toEqual([]);
	}
}

const rename = ({ query }: Setup, signInId: string) =>
	query(`UPDATE ${SIGN_INS} SET device_display_name = 'Renamed' WHERE sign_in_id = '${signInId}'`);

async function checkChangedDevice(setup: Setup, t: App) {
	const { id, token } = await invite(t);
	const shown = await openPage(t, token, newDevice("device-renamed"));
	await rename(setup, shown.signInId);
	expect((await shown.post(shown.fields)).status).toBe(403);
	expect(await signInRow(setup, shown.signInId)).toMatchObject({ state: "started" });

	const pending = await toProvider(t, token, newDevice("device-renamed-later"));
	const signIns = await setup.query(
		`SELECT sign_in_id FROM ${SIGN_INS} WHERE device_id = 'device-renamed-later'`,
	);
	await rename(setup, String(signIns[0]?.sign_in_id));
	expect((await finish(t, pending, {})).status).toBe(403);
	expect(await row(setup.query, id)).toMatchObject({ state: "invited", claim_subject: null });
}

/** The setup's store, renaming the device once the callback has read what it is about to spend. */
const renamingStore = (setup: Setup) => () => {
	const store = setup.storeFactory();
	const operations = store.personInvitations;
	if (!operations) throw new Error("The store has no person invitations");
	const storage = operations.storage.bind(operations);
	operations.storage = () => {
		const real = storage();
		const batch: typeof real.backend.batch = async (statements) => {
			const results = await real.backend.batch(statements);
			if (statements[0]?.sql.includes("WHERE binder_hash = ? AND state = 'pending'"))
				await setup.query(`UPDATE ${SIGN_INS} SET device_display_name = 'Renamed'
 WHERE device_id = 'device-raced'`);
			return results;
		};
		return { ...real, backend: { batch } as typeof real.backend };
	};
	return store;
};

async function checkRacedDevice(setup: Setup, t: App) {
	const { id, token } = await invite(t);
	const raced = await personSignInApp(renamingStore(setup));
	const pending = await toProvider(raced, token, newDevice("device-raced"));
	expect((await finish(raced, pending, {})).status).toBe(403);
	expect(await row(setup.query, id)).toMatchObject({ state: "invited", claim_subject: null });
}

/** A sign-in that the release before this one bound to a browser holds the state's plain hash. */
async function checkEarlierSignIn(setup: Setup, t: App) {
	const { id, token } = await invite(t);
	const pending = await toProvider(t, token, newDevice("device-earlier"));
	const state = new URL(pending.callbackUrl).searchParams.get("state") ?? "";
	await setup.query(`UPDATE ${SIGN_INS} SET state_hash = '${fingerprintPublicKey(state)}'
 WHERE device_id = 'device-earlier'`);
	expect((await finish(t, pending, {})).status).toBe(403);
	expect(await row(setup.query, id)).toMatchObject({ state: "invited", claim_subject: null });
}

const adminView = async (setup: Setup, id: string, groupId = "adopted") => {
	const store = setup.storeFactory();
	try {
		if (!store.personInvitations) throw new Error("The store has no person invitations");
		return await readClaimedPersonDevice(store.personInvitations, groupId, id);
	} finally {
		await store.close();
	}
};

async function checkAdminView(setup: Setup, t: App) {
	const { id, token } = await invite(t);
	const device = newDevice("device-admin");
	expect(await adminView(setup, id)).toBeNull();
	const result = await finish(t, await toProvider(t, token, device), {});
	expect(result).toMatchObject(WAITING);
	expect(result.body).toContain(WAITING_COPY);
	expect(await adminView(setup, id)).toEqual({ deviceName: "Laptop", shortKey: shortKey(device) });
	// The claim is for the name that was confirmed. Another name for the same key isn't waiting.
	const renamed = await toProvider(t, token, device, cookieJar(), "Another laptop");
	expect(await finish(t, renamed, {})).toMatchObject(REFUSED);
	expect(await adminView(setup, id)).toEqual({ deviceName: "Laptop", shortKey: shortKey(device) });
	expect(await finish(t, await toProvider(t, token, device), {})).toMatchObject(WAITING);
	expect(await adminView(setup, id, "another-group")).toBeNull();
	const listed = await t.app.request(
		`${SIGN_IN_ORIGIN}/v1/admin/person-invitations?version=1&group_id=adopted`,
		{ headers: { "X-Codemem-Coordinator-Admin": t.secret } },
	);
	const list = await listed.text();
	expect(list).toContain(id);
	for (const hidden of ["claim_", "Laptop", "SHA256:", fingerprintPublicKey(device.publicKey)])
		expect(list).not.toContain(hidden);
}

async function checkSpaceWaitingCopy(t: App) {
	const { link } = await admin(t, "", {
		destination_kind: "space",
		destination_id: "space-active",
		intended_email: "person@example.test",
		expires_at: new Date(Date.now() + 3_600_000).toISOString(),
	});
	const token = new URL(link).hash.slice(1);
	const pending = await toProvider(t, token, newDevice("device-space"));
	const result = await finish(t, pending, {});
	expect(result).toMatchObject(WAITING);
	expect(result.body).toContain(WAITING_COPY);
}

/** A claim made without a confirmation is never shown for approval, or reported as waiting. */
async function checkEarlierClaim(setup: Setup, t: App) {
	const { id, token } = await invite(t);
	const device = newDevice("device-unconfirmed");
	await setup.query(`UPDATE coordinator_person_invitations SET state = 'claimed', claimed_at = 'then',
 claim_issuer = 'https://accounts.google.com', claim_subject = 'subject-new',
 claim_email = 'person@example.test', claim_auth_config_revision = '${"a".repeat(64)}',
 claim_device_id = '${device.id}', claim_public_key = '${device.publicKey}',
 claim_key_fingerprint = '${fingerprintPublicKey(device.publicKey)}' WHERE invitation_id = '${id}'`);
	const before = await row(setup.query, id);
	expect(await adminView(setup, id)).toBeNull();
	expect(await finish(t, await toProvider(t, token, device), {})).toMatchObject(REFUSED);
	expect(await row(setup.query, id)).toEqual(before);
}

export async function checkPersonDeviceConfirmation(setup: Setup) {
	for (const sql of PERSON_INVITATION_SEED) await setup.query(sql);
	const t = await personSignInApp(setup.storeFactory);
	await checkPage(setup, t);
	await checkConfirmationRequired(setup, t);
	await checkHostileName(t);
	await checkUnusablePage(setup, t);
	await checkChangedDevice(setup, t);
	await checkRacedDevice(setup, t);
	await checkEarlierSignIn(setup, t);
	await checkAdminView(setup, t);
	await checkSpaceWaitingCopy(t);
	await checkEarlierClaim(setup, t);
}
