import { expect, it } from "vitest";
import { PERSON_INVITATION_LINK_PATH } from "./coordinator-person-invitation.js";
import {
	personSignInApp,
	SIGN_IN_ORIGIN,
} from "./coordinator-person-invitation-app-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

const ADDRESS = `${SIGN_IN_ORIGIN}${PERSON_INVITATION_LINK_PATH}`;

it("tells someone who opens an invitation link in a browser how to accept it in codemem", () =>
	withSqliteCoordinator(async ({ storeFactory }) => {
		const { app } = await personSignInApp(storeFactory, { joins: true });
		const page = await app.request(ADDRESS);
		expect(page.status).toBe(200);
		expect(page.headers.get("Content-Type")).toContain("text/html");
		expect(page.headers.get("Cache-Control")).toBe("no-store");
		expect(page.headers.get("Referrer-Policy")).toBe("no-referrer");
		expect(page.headers.get("Set-Cookie")).toBeNull();
		const html = await page.text();
		expect(html).toContain("version 0.56.0 or later");
		expect(html).toContain("<strong>Review an invite</strong>");
		expect(html).toContain("codemem coordinator invitation accept");
		expect(html).not.toMatch(/<script|<form/u);
	}));

it("repeats nothing from the address", () =>
	withSqliteCoordinator(async ({ storeFactory }) => {
		const { app } = await personSignInApp(storeFactory, { joins: true });
		const plain = await (await app.request(ADDRESS)).text();
		const changed = await app.request(`${ADDRESS}?team=printable-secret`);
		expect(await changed.text()).toBe(plain);
	}));

it("serves no page while invited people can't join", () =>
	withSqliteCoordinator(async ({ storeFactory }) => {
		const { app } = await personSignInApp(storeFactory, { joins: false });
		expect((await app.request(ADDRESS)).status).toBe(404);
	}));
