import { expect } from "vitest";
import { GROUP, routeTest, SPACE } from "./coordinator-access-route-test-fixture.js";
import { deviceKey } from "./coordinator-device-headless-link-test-fixtures.js";

const PATH = `/v1/admin/groups/${encodeURIComponent(GROUP)}/kept-access`;
const stores = routeTest(PATH);
type Fixture = Parameters<Parameters<typeof stores>[1]>[0];

/** The member has its own entry in the Space, and Ada was removed from a Team. */
async function removedAda({ adopt, db, store, member }: Fixture) {
	await adopt();
	db.prepare("INSERT INTO coordinator_space_audience_entries VALUES (?, 'device', ?, ?, NULL)").run(
		SPACE,
		member.deviceId,
		member.fingerprint,
	);
	const person = { groupId: GROUP, teamId: "team", identityId: "ada" };
	const recorded = await store.recordTeamMemberRemoval?.(person);
	const entry = {
		scope_id: SPACE,
		device_id: member.deviceId,
		key_fingerprint: member.fingerprint,
		ownership_binding_id: null,
		membership_epoch: 0,
		audience_revision: 1,
	};
	const removal_seq = recorded?.removal.removal_seq ?? 0;
	return { identity_id: "ada", reviewed_removal: 0, removal_seq, entries: [entry] };
}

const count = ({ db }: Fixture) =>
	db.prepare("SELECT count(*) FROM coordinator_kept_access").pluck().get();

stores("stores a kept entry, and says for whom it was kept", async (fixture) => {
	const { send, members, member } = fixture;
	const request = await removedAda(fixture);
	const [entry] = request.entries;
	const before = await send("GET");
	expect(before).toEqual({
		status: 200,
		body: {
			group_id: GROUP,
			removals: [{ identity_id: "ada", number: expect.any(Number) }],
			entries: [{ ...entry, kept_for: null }],
			request_nonce: before.nonce,
		},
		nonce: before.nonce,
		again: before.again,
	});

	const kept = await send("POST", request);

	expect(kept).toMatchObject({ status: 200, body: { group_id: GROUP, request_nonce: kept.nonce } });
	expect(kept.body.stored).toEqual([{ scope_id: SPACE, device_id: member.deviceId }]);
	expect((await send("GET")).body.entries).toEqual([{ ...entry, kept_for: "ada" }]);
	expect(members()).toEqual(["member active"]);
});

stores("answers only an admin whose device is enrolled and signs the request", async (fixture) => {
	const { send, member } = fixture;
	const request = await removedAda(fixture);
	const refused = [
		{ secret: "wrong" },
		{ key: deviceKey("stranger") },
		{ signedBody: JSON.stringify({ ...request, removal_seq: 99 }) },
		{ path: "/v1/admin/groups/elsewhere/kept-access" },
	];
	for (const as of refused) {
		const answer = await send("POST", request, as);
		expect(answer.status).toBeGreaterThanOrEqual(400);
		expect(answer.body).not.toHaveProperty("stored");
	}
	for (const as of [{ secret: "wrong" }, { key: deviceKey("stranger") }])
		expect((await send("GET", undefined, as)).body).not.toHaveProperty("entries");
	expect(count(fixture)).toBe(0);
	expect(member.deviceId).toBe("member");
});

stores("refuses a request that it can't read", async (fixture) => {
	const request = await removedAda(fixture);
	const [entry] = request.entries;
	const { removal_seq: _removal, ...incomplete } = request;
	const bodies: object[] = [
		{},
		incomplete,
		{ ...request, extra: true },
		{ ...request, identity_id: 7 },
		{ ...request, reviewed_removal: -1 },
		{ ...request, removal_seq: "1" },
		{ ...request, entries: [] },
		{ ...request, entries: {} },
		{ ...request, entries: [entry, null] },
		{ ...request, entries: [{ ...entry, extra: true }] },
		{ ...request, entries: [{ ...entry, membership_epoch: 0.5 }] },
		{ ...request, entries: [{ ...entry, audience_revision: null }] },
		{ ...request, entries: [{ ...entry, ownership_binding_id: undefined }] },
	];
	for (const body of bodies)
		expect(await fixture.send("POST", body)).toMatchObject({
			status: 400,
			body: { error: "kept_access_invalid" },
		});
	expect(count(fixture)).toBe(0);
});

stores("says that it's unavailable without the table", async (fixture) => {
	const request = await removedAda(fixture);
	fixture.db.exec("DROP TABLE coordinator_kept_access");
	const unavailable = { status: 503, body: { error: "kept_access_unavailable" } };
	expect(await fixture.send("GET")).toMatchObject(unavailable);
	expect(await fixture.send("POST", request)).toMatchObject(unavailable);
});
