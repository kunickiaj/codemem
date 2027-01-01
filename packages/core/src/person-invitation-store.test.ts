import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import type { PersonInvitationLink } from "./person-invitation-link.js";
import {
	clearOldInvitations,
	forgetAcceptedInvitation,
	InvitationReplacementRequiredError,
	listAcceptedInvitations,
	readOpenInvitation,
	saveAcceptedInvitation,
	updateAcceptedInvitation,
} from "./person-invitation-store.js";
import { ENDED_INVITATION_STATES } from "./person-invitation-store-schema.js";
import { applySchemaMigrations, SCHEMA_MIGRATIONS } from "./schema-migrations.js";
import { initTestSchema } from "./test-utils.js";

const DAY = 86_400_000;
const KEEP = { replaceOpen: false };
const link = (
	letter: string,
	origin = "https://coordinator.example.test",
): PersonInvitationLink => ({
	origin,
	token: letter.repeat(43),
});
const at = (ms: number) => new Date(ms).toISOString();

let db: Database.Database;
beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
});

describe("the invitations that someone accepted on this device", () => {
	it("keeps how far a link got when it is opened again", () => {
		const { key } = saveAcceptedInvitation(db, link("a"), KEEP);
		const waiting = updateAcceptedInvitation(db, key, {
			state: "waiting",
			coordinatorId: "coordinator",
			invitationId: "invitation",
			expiresAt: at(DAY),
		});
		expect(waiting).toMatchObject({ state: "waiting", token: "a".repeat(43) });
		expect(saveAcceptedInvitation(db, link("a"), KEEP)).toEqual(waiting);
		expect(updateAcceptedInvitation(db, key, { state: "approved" })).toEqual({
			...waiting,
			state: "approved",
		});
		expect(listAcceptedInvitations(db)).toHaveLength(1);
	});

	it.each(["https://coordinator.example.test", "https://other.example.test"])(
		"asks before a link of %s takes the place of the open one",
		(origin) => {
			const first = saveAcceptedInvitation(db, link("a"), KEEP);
			expect(() => saveAcceptedInvitation(db, link("b", origin), KEEP)).toThrow(
				InvitationReplacementRequiredError,
			);
			expect(listAcceptedInvitations(db)).toEqual([first]);
			const second = saveAcceptedInvitation(db, link("b", origin), { replaceOpen: true });
			expect(listAcceptedInvitations(db)).toEqual([second]);
		},
	);

	it.each(ENDED_INVITATION_STATES)("deletes the link once the invitation is %s", (state) => {
		const { key } = saveAcceptedInvitation(db, link("a"), KEEP);
		const ended = updateAcceptedInvitation(db, key, { state });
		expect(ended).toMatchObject({ state, token: null });
		expect(readOpenInvitation(db)).toBeNull();
		// A late answer doesn't bring it back.
		expect(updateAcceptedInvitation(db, key, { state: "waiting" })).toEqual(ended);
		// The next one doesn't have to ask.
		expect(saveAcceptedInvitation(db, link("b"), KEEP).state).toBe("sign_in_needed");
	});

	it("starts over with a link that ended, unless its person joined", () => {
		const states = ENDED_INVITATION_STATES.map((state) => {
			const { key } = saveAcceptedInvitation(db, link("a"), KEEP);
			updateAcceptedInvitation(db, key, { state });
			const again = saveAcceptedInvitation(db, link("a"), KEEP);
			forgetAcceptedInvitation(db, key);
			return [state, again.state, again.token !== null];
		});
		expect(states).toEqual([
			["joined", "joined", false],
			["cancelled", "sign_in_needed", true],
			["expired", "sign_in_needed", true],
			["unavailable", "sign_in_needed", true],
		]);
	});

	it("keeps that link as it is while another is open, unless the person replaces that one", () => {
		const { key } = saveAcceptedInvitation(db, link("a"), KEEP);
		updateAcceptedInvitation(db, key, { state: "unavailable" });
		saveAcceptedInvitation(db, link("b"), KEEP);
		const before = listAcceptedInvitations(db);
		expect(() => saveAcceptedInvitation(db, link("a"), KEEP)).toThrow(
			InvitationReplacementRequiredError,
		);
		expect(listAcceptedInvitations(db)).toEqual(before);
		const again = saveAcceptedInvitation(db, link("a"), { replaceOpen: true });
		expect(listAcceptedInvitations(db)).toEqual([again]);
	});

	it("deletes the link that someone gave up", () => {
		const { key } = saveAcceptedInvitation(db, link("a"), KEEP);
		expect(forgetAcceptedInvitation(db, key)).toBe(true);
		expect(forgetAcceptedInvitation(db, key)).toBe(false);
		expect(listAcceptedInvitations(db)).toEqual([]);
	});

	it("deletes each row 30 days after it ended, expired or was opened", () => {
		const now = Date.now();
		const left = (time: number) => {
			clearOldInvitations(db, time);
			return listAcceptedInvitations(db).length;
		};
		const opened = saveAcceptedInvitation(db, link("a"), KEEP);
		expect([left(now + 29 * DAY), left(now + 31 * DAY)]).toEqual([1, 0]);
		saveAcceptedInvitation(db, link("a"), KEEP);
		updateAcceptedInvitation(db, opened.key, { state: "waiting", expiresAt: at(now + 5 * DAY) });
		expect([left(now + 34 * DAY), left(now + 36 * DAY)]).toEqual([1, 0]);
		saveAcceptedInvitation(db, link("a"), KEEP);
		updateAcceptedInvitation(db, opened.key, { state: "cancelled", expiresAt: at(now - 90 * DAY) });
		expect([left(now + 29 * DAY), left(now + 31 * DAY)]).toEqual([1, 0]);
	});

	it("survives an earlier release that opens the store", () => {
		const saved = saveAcceptedInvitation(db, link("a"), KEEP);
		const earlier = SCHEMA_MIGRATIONS.slice(
			0,
			SCHEMA_MIGRATIONS.findIndex(({ name }) => name === "accepted_person_invitations"),
		);
		expect(applySchemaMigrations(db, earlier)).toEqual([]);
		expect(applySchemaMigrations(db)).toEqual([]);
		expect(listAcceptedInvitations(db)).toEqual([saved]);
	});
});
