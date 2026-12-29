import { expect, it, vi } from "vitest";
import { createCoordinatorApp } from "./coordinator-api.js";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import {
	addAudience,
	arrangeRestoringChange,
	CHANGES,
} from "./coordinator-restored-access-test-harness.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";

/** The store calls that a restoring change makes, each sent as the request of its route. */
function overHttp(store: CoordinatorStore, tokens: Map<string, string>) {
	const app = createCoordinatorApp({
		storeFactory: () => store,
		runtime: { adminSecret: () => "fixture", now: () => "2026-12-10T00:00:00.000Z" },
		requestVerifier: async () => true,
	});
	const send = async (path: string, body: object, method = "POST") => {
		const response = await app.request(path, {
			method,
			headers: { "Content-Type": "application/json", "X-Codemem-Coordinator-Admin": "fixture" },
			body: JSON.stringify(body),
		});
		return { status: response.status, body: await response.json() };
	};
	const key = (d: { deviceId: string; publicKey: string; fingerprint: string }) => ({
		device_id: d.deviceId,
		public_key: d.publicKey,
		fingerprint: d.fingerprint,
	});
	const calls: Partial<CoordinatorStore> = {};
	const answer = <T>(call: unknown) => call as T;
	calls.setDeviceEnabled = answer((group_id: string, device_id: string) =>
		send("/v1/admin/devices/enable", { group_id, device_id }),
	);
	calls.enrollDevice = answer(
		(group_id: string, d: Parameters<typeof key>[0], invite?: { inviteId: string }) =>
			invite
				? send("/v1/join", { token: tokens.get(invite.inviteId), ...key(d) })
				: send("/v1/admin/devices", { group_id, ...key(d) }),
	);
	calls.reviewJoinRequest = answer(({ requestId }: { requestId: string }) =>
		send("/v1/admin/join-requests/approve", { request_id: requestId }),
	);
	calls.consumeRecipientInvite = answer(
		(i: Parameters<CoordinatorStore["consumeRecipientInvite"]>[0]) =>
			send("/v1/join", {
				token: i.token,
				invite_kind: i.inviteKind,
				identity_id: i.identityId,
				...key(i),
			}),
	);
	calls.unarchiveGroup = answer((group_id: string) =>
		send("/v1/admin/groups/unarchive", { group_id }),
	);
	calls.updateScope = answer(({ scopeId, status }: { scopeId: string; status: string }) =>
		send(
			`/v1/admin/groups/route-${changeIndex(scopeId)}-group/scopes/${scopeId}`,
			{ status },
			"PATCH",
		),
	);
	return calls as CoordinatorStore;
}

// The route for Project invitations is paused in this version and refuses before the store.
const ROUTES = CHANGES.filter((change) => change !== "a Project invitation");

const changeIndex = (scopeId: string) => scopeId.split("-")[1];

it.each(
	ROUTES.flatMap((change) => [
		{ change, state: "frozen", error: "group_access_frozen" } as const,
		{ change, state: "adopted", error: "scope_membership_managed" } as const,
	]),
)(
	"the route for $change answers 409 in a group that is $state",
	async ({ change, state, error }) => {
		// Arrange
		const { store, db } = setupStore("SQLite");
		const tokens = new Map<string, string>();
		const createInvite = store.createInvite.bind(store);
		vi.spyOn(store, "createInvite").mockImplementation(async (input) => {
			const invite = await createInvite(input);
			tokens.set(invite.invite_id, invite.token);
			return invite;
		});
		const close = vi.spyOn(store, "close").mockResolvedValue();
		const exec = async (sql: string, ...values: unknown[]) => {
			db.prepare(sql).run(...values);
		};
		const rows = async (sql: string, ...values: unknown[]) => db.prepare(sql).all(...values);
		try {
			const { act, groupId, scopeId, deviceId } = await arrangeRestoringChange(
				{ store, exec, rows },
				change,
				"route",
			);
			const routes = overHttp(store, tokens);
			await closeGroup(exec, groupId, state);
			if (state === "adopted") await addAudience({ exec }, { groupId, scopeId });

			// Act and assert
			// A refused turn-on in an adopted group also names the Spaces.
			expect(await act(routes)).toMatchObject({ status: 409, body: { error } });
			await store.revokeScopeMembership({ effectId: "end", scopeId, deviceId });
			expect(await act(routes)).toMatchObject({ status: 200, body: { ok: true } });
		} finally {
			close.mockRestore();
			await store.close();
			if (db.open) db.close();
		}
	},
);
