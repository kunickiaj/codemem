import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import {
	COORDINATOR,
	OTHER_ADDRESS,
	openTwoGroups,
	spaceOf,
	type TwoGroups,
} from "./group-refusal-test-fixtures.js";
import { hiddenMemoryReport } from "./hidden-memories.js";
import { groupsNotSyncedSinceRestored } from "./refused-groups.js";
import { refreshConfiguredScopeMembershipCache } from "./scope-membership-cache.js";
import { MemoryStore } from "./store.js";
import { applyReplicationOps } from "./sync-replication.js";
import { pairedSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

const VIEW = "/v1/group-view";
const LIST = "/v1/scopes";
const MEMBERS = "/members";
const REFUSED = { coordinator_id: COORDINATOR, group_id: "team-a", reason: "device_disabled" };
const ONE_GROUP = { groups: ["team-a"] };
let f: TwoGroups;

beforeEach(async () => {
	f = await openTwoGroups();
	expect((await f.refresh()).status).toBe("refreshed");
	expect([f.shows("team-a"), f.shows("team-b")]).toEqual([true, true]);
});

afterEach(() => {
	f.close();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

/** The device is disabled in the first group, and has noticed. */
async function refuse() {
	await f.setEnabled("team-a", false);
	await f.refresh();
	expect(f.refusals()).toEqual([REFUSED]);
	expect(f.shows("team-a")).toBe(false);
}

/** Replaces fields of the coordinator's answer. */
const withFields = (fields: Record<string, unknown>) => async (response: Response) =>
	Response.json({ ...(await response.json()), ...fields }, { status: response.status });

const removeEnrollment = () => f.coordinator.removeDevice("team-a", f.deviceId);
const block = () => {
	const { db } = f.coordinator;
	db.prepare(`INSERT INTO coordinator_device_revocations(subject_kind, subject_value, revocation_id,
			evidence_group_id, evidence_device_id, evidence_public_key, evidence_fingerprint, created_at)
		VALUES ('device_id', ?, 'blocked', 'team-a', ?, 'evidence', 'evidence', '2026-12-01')`).run(
		f.deviceId,
		f.deviceId,
	);
};

function changeDevice(part: "key" | "ID") {
	if (part === "key") f.replaceKey();
	else f.store.db.exec("UPDATE sync_device SET device_id = 'renamed'");
}

describe("storing a refusal", () => {
	it.each([
		["disabled", "device_disabled", () => f.setEnabled("team-a", false)],
		["removed", "device_removed", removeEnrollment],
	] as const)(
		"hides the received memories of a group where the device is %s",
		async (_, reason, end) => {
			const count = () => f.store.db.prepare("SELECT count(*) FROM memory_items").pluck().get();
			const memories = count();
			await end();

			expect(await f.refresh()).toMatchObject({
				status: "partial",
				groups: [
					{ groupId: "team-a", error: "Coordinator membership snapshot failed (403)" },
					{ groupId: "team-b", status: "refreshed" },
				],
			});

			expect(f.refusals()).toEqual([{ ...REFUSED, reason }]);
			expect([f.shows("team-a"), f.shows("team-b")]).toEqual([false, true]);
			expect(count()).toBe(memories);
		},
	);

	it("hides them when the coordinator blocks the device", async () => {
		block();
		await f.refresh(ONE_GROUP);
		expect(f.refusals()).toEqual([{ ...REFUSED, reason: "device_revoked" }]);
	});

	it("stores a refusal that a member list gives", async () => {
		f.onNext(LIST, () => f.setEnabled("team-a", false));
		await f.refresh(ONE_GROUP);
		expect(f.refusals()).toEqual([REFUSED]);
	});

	it.each([LIST, MEMBERS])(
		"stores nothing unless every field of %s names the request",
		async (path) => {
			for (const field of ["request_nonce", "group_id", "device_id", "key_id"])
				for (const value of [undefined, null, "other"]) {
					if (path === MEMBERS) f.onNext(LIST, () => f.setEnabled("team-a", false));
					else await f.setEnabled("team-a", false);
					f.onNext(path, withFields({ [field]: value }));
					await f.refresh(ONE_GROUP);
					expect([field, value, f.refusals()]).toEqual([field, value, []]);
					await f.setEnabled("team-a", true);
				}
			expect(f.shows("team-a")).toBe(true);
		},
	);

	it.each([
		["another error", 403, { error: "scope_membership_required" }],
		["another status", 401, {}],
		["a missing group", 404, {}],
		["a conflict", 409, {}],
		["a rate limit", 429, {}],
		["a server error", 500, {}],
		["a success", 200, {}],
	])("stores nothing for %s", async (_, status, fields) => {
		await f.setEnabled("team-a", false);
		f.onNext(LIST, async (response) =>
			Response.json({ ...(await response.json()), ...fields }, { status }),
		);
		await f.refresh(ONE_GROUP);
		expect(f.refusals()).toEqual([]);
	});

	it.each([
		["the network fails", () => Promise.reject(new Error("offline"))],
		["the answer can't be read", () => new Response("<html>", { status: 403 })],
	])("stores nothing when %s", async (_, answer) => {
		f.onNext(LIST, answer);
		await f.refresh(ONE_GROUP);
		expect(f.refusals()).toEqual([]);
	});

	it("stores nothing from a coordinator that doesn't name the request, and hides nothing", async () => {
		await f.setEnabled("team-a", false);
		f.onNext(LIST, () => Response.json({ error: "device_disabled" }, { status: 403 }));
		await f.refresh(ONE_GROUP);
		expect([f.refusals(), f.shows("team-a")]).toEqual([[], true]);
	});

	it("stores nothing from a coordinator on this computer without HTTPS", async () => {
		await f.setEnabled("team-a", false);
		const url = "http://127.0.0.1:7347";
		f.configure({ url });
		expect(await f.refresh({ url, ...ONE_GROUP })).toMatchObject({
			groups: [{ error: "Coordinator membership snapshot failed (403)" }],
		});
		expect(f.refusals()).toEqual([]);
	});

	it.each([
		["address", { url: OTHER_ADDRESS }],
		["groups", { groups: ["team-b"] }],
	])("stores nothing when the %s changed in the settings meanwhile", async (_, settings) => {
		await f.setEnabled("team-a", false);
		f.onNext(LIST, () => f.configure(settings));
		await f.refresh(ONE_GROUP);
		expect(f.refusals()).toEqual([]);
	});

	it.each(["key", "ID"] as const)(
		"stores nothing when the device's %s changed meanwhile",
		async (part) => {
			await f.setEnabled("team-a", false);
			f.onNext(LIST, () => changeDevice(part));
			await f.refresh(ONE_GROUP);
			expect(f.refusals()).toEqual([]);
		},
	);

	it("asks nothing more for a refusal that is stored already", async () => {
		await refuse();
		f.requests.length = 0;
		await delayed(LIST, () => f.refresh(ONE_GROUP));
		expect(f.requests).toEqual([`${LIST} team-a`, `${LIST} team-a`]);
	});
});

describe("lifting a refusal", () => {
	beforeEach(refuse);

	it("shows the memories again when the group accepts the device", async () => {
		await f.setEnabled("team-a", true);
		f.requests.length = 0;
		await f.refresh();
		expect(f.requests).toEqual([
			`${LIST} team-a`,
			`${LIST}/${spaceOf("team-a")}/members team-a`,
			`${VIEW} team-a`,
			`${LIST} team-b`,
			`${LIST}/${spaceOf("team-b")}/members team-b`,
		]);
		expect([f.refusals(), f.shows("team-a")]).toEqual([[], true]);

		f.requests.length = 0;
		await f.refresh();
		expect(f.requests).not.toContain(`${VIEW} team-a`);
	});

	it.each(["request_nonce", "group_id", "device_id", "key_id", "version", "items", "devices"])(
		"keeps it when the view has another %s",
		async (field) => {
			await f.setEnabled("team-a", true);
			for (const value of [undefined, "other"]) {
				f.onNext(VIEW, withFields({ [field]: value }));
				expect((await f.refresh(ONE_GROUP)).status).toBe("refreshed");
				expect(f.refusals()).toEqual([REFUSED]);
			}
		},
	);

	it.each([201, 401, 403, 404, 422, 429, 503])(
		"keeps it when the view answers %i",
		async (status) => {
			await f.setEnabled("team-a", true);
			f.onNext(VIEW, async (response) => Response.json(await response.json(), { status }));
			expect((await f.refresh(ONE_GROUP)).status).toBe("refreshed");
			expect(f.refusals()).toEqual([REFUSED]);
		},
	);

	it("keeps it while the view can't be reached", async () => {
		await f.setEnabled("team-a", true);
		f.onNext(VIEW, () => Promise.reject(new Error("offline")));
		expect((await f.refresh(ONE_GROUP)).status).toBe("refreshed");
		expect(f.refusals()).toEqual([REFUSED]);
	});

	it("asks for no view when the ordinary refresh failed", async () => {
		await f.setEnabled("team-a", true);
		f.onNext(MEMBERS, () => new Response(null, { status: 503 }));
		f.requests.length = 0;
		await f.refresh(ONE_GROUP);
		expect(f.requests).not.toContain(`${VIEW} team-a`);
		expect(f.refusals()).toEqual([REFUSED]);
	});
});

describe("what a view must confirm to lift a refusal", () => {
	beforeEach(refuse);

	/** Changes the first Space, or this device's entry in it, as the view shows them. */
	const inView =
		(
			change: (item: {
				scope: Record<string, unknown>;
				members: Record<string, unknown>[];
			}) => void,
		) =>
		async (response: Response) => {
			const view = await response.json();
			change(view.items[0]);
			return Response.json(view);
		};

	it.each([
		[
			"not the Space",
			async (response: Response) => withFields({ items: [], devices: [] })(response),
		],
		[
			"not this device in it",
			inView((item) => {
				item.members = [];
			}),
		],
		[
			"another epoch of the Space",
			inView(({ scope, members }) => {
				scope.membership_epoch = 2;
				for (const member of members) member.membership_epoch += 1;
			}),
		],
		[
			"another epoch of the membership",
			inView(({ members }) => {
				for (const member of members) member.membership_epoch += 1;
			}),
		],
	])("keeps it when the view has %s", async (_, change) => {
		await f.setEnabled("team-a", true);
		f.onNext(VIEW, change);
		await f.refresh(ONE_GROUP);
		expect(f.refusals()).toEqual([REFUSED]);
		await f.refresh(ONE_GROUP);
		expect(f.refusals()).toEqual([]);
	});

	it("also checks a Space that a rule on this device hides now", async () => {
		await f.setEnabled("team-a", true);
		const deny = f.store.db.prepare(`INSERT INTO recipient_policy_deny_overlays(
				scope_id, device_id, canonical_project_identity, generation, reason_code, created_at,
				updated_at)
			VALUES (?, ?, 'api', 1, 'test', '2026-12-01', '2026-12-01')`);
		deny.run(spaceOf("team-a"), f.deviceId);
		f.onNext(VIEW, withFields({ items: [], devices: [] }));
		await f.refresh(ONE_GROUP);
		expect(f.refusals()).toEqual([REFUSED]);
	});

	it.each([
		["address", { url: OTHER_ADDRESS }],
		["groups", { groups: ["team-b"] }],
	])("keeps it when the %s changed in the settings meanwhile", async (_, settings) => {
		await f.setEnabled("team-a", true);
		f.onNext(VIEW, () => f.configure(settings));
		await f.refresh(ONE_GROUP);
		expect(f.refusals()).toEqual([REFUSED]);
	});

	it.each(["key", "ID"] as const)(
		"keeps it when the device's %s changed meanwhile",
		async (part) => {
			await f.setEnabled("team-a", true);
			f.onNext(VIEW, () => changeDevice(part));
			await f.refresh(ONE_GROUP);
			expect(f.refusals()).toEqual([REFUSED]);
		},
	);

	it("keeps it when a coordinator without HTTPS sends the view", async () => {
		const url = "http://127.0.0.1:7347";
		f.store.db.prepare("UPDATE space_read_denials SET coordinator_id = ?").run(url);
		f.configure({ url });
		await f.setEnabled("team-a", true);
		await f.refresh({ url, ...ONE_GROUP });
		expect(f.refusals()).toEqual([{ ...REFUSED, coordinator_id: url }]);
	});

	it("keeps it when only the Space's epoch in the view is another", async () => {
		await f.setEnabled("team-a", true);
		// A membership can be ahead of its Space.
		await f.coordinator.grantScopeMembership({
			scopeId: spaceOf("team-a"),
			deviceId: f.deviceId,
			effectId: "grant-ahead",
			membershipEpoch: 2,
		});
		f.onNext(
			VIEW,
			inView(({ scope }) => {
				scope.membership_epoch = 2;
			}),
		);
		await f.refresh(ONE_GROUP);
		expect(f.refusals()).toEqual([REFUSED]);
		await f.refresh(ONE_GROUP);
		expect(f.refusals()).toEqual([]);
	});

	it("keeps another group's refusal, and one under another address or key", async () => {
		const add = f.store.db.prepare(`INSERT INTO space_read_denials SELECT ?, ?, device_id, ?, '',
			reason, denied_at FROM space_read_denials WHERE group_id = 'team-a' LIMIT 1`);
		const key = f.store.db.prepare("SELECT key_id FROM space_read_denials").pluck().get();
		add.run(COORDINATOR, "team-b", key);
		add.run(OTHER_ADDRESS, "team-a", key);
		add.run(COORDINATOR, "team-a", "another-key");
		await f.setEnabled("team-a", true);
		await f.refresh(ONE_GROUP);
		expect(f.refusals()).toHaveLength(3);
	});

	it("keeps it when the device is disabled again before the view", async () => {
		await f.setEnabled("team-a", true);
		f.onNext(MEMBERS, () => f.setEnabled("team-a", false));
		await f.refresh(ONE_GROUP);
		expect(f.refusals()).toEqual([REFUSED]);
	});
});

/**
 * Starts a refresh, waits until the coordinator answered its request for `path`, runs `meanwhile`,
 * and then lets the answer arrive.
 */
async function delayed(
	path: string,
	meanwhile: () => Promise<unknown>,
	settings: Parameters<TwoGroups["refresh"]>[0] = {},
) {
	const answered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	f.onNext(
		path,
		() => {
			answered.resolve();
			return release.promise;
		},
		{ host: settings.url },
	);
	const refresh = f.refresh({ ...ONE_GROUP, ...settings });
	await answered.promise;
	await meanwhile();
	release.resolve();
	return refresh;
}

describe("after the coordinator's address changed in the settings", () => {
	const SAME_WRITTEN_DIFFERENTLY = "https://COORD.example.test:443";
	const spaceAddress = () =>
		f.store.db
			.prepare("SELECT coordinator_id FROM replication_scopes WHERE scope_id = ?")
			.pluck()
			.get(spaceOf("team-a"));

	describe.each([OTHER_ADDRESS, SAME_WRITTEN_DIFFERENTLY])("to %s", (url) => {
		beforeEach(() => f.configure({ url }));

		it("a refusal hides nothing until a refresh worked, and the memories are listed", async () => {
			await f.setEnabled("team-a", false);
			for (const _ of [1, 2]) {
				await f.refresh({ url, ...ONE_GROUP });
				expect(f.refusals()).toEqual([{ ...REFUSED, coordinator_id: url }]);
				expect(f.shows("team-a")).toBe(true);
				expect(hiddenMemoryReport(f.store)).toEqual({
					hidden: [],
					unclear: [{ space_id: spaceOf("team-a"), memories: 1 }],
				});
			}
			await f.setEnabled("team-a", true);
			await f.refresh({ url, ...ONE_GROUP });
			expect([f.refusals(), spaceAddress()]).toEqual([[], url]);
			await f.setEnabled("team-a", false);
			await f.refresh({ url, ...ONE_GROUP });
			expect(f.shows("team-a")).toBe(false);
		});

		it("a lift under one address leaves a Space hidden that was refused under the other", async () => {
			f.configure({});
			await refuse();
			f.configure({ url });
			await f.refresh({ url, ...ONE_GROUP });
			expect(f.refusals()).toHaveLength(2);
			// The Space isn't in any answer now, so its record stays under the old address.
			await f.setEnabled("team-a", true);
			f.onNext(LIST, async (response) => withFields({ items: [] })(response));
			f.onNext(VIEW, async (response) => withFields({ items: [], devices: [] })(response));
			await f.refresh({ url, ...ONE_GROUP });
			expect([f.refusals(), spaceAddress()]).toEqual([[REFUSED], COORDINATOR]);
			expect(f.shows("team-a")).toBe(false);
		});
	});
});

describe("what a lift changes", () => {
	it("notes when access came back, until the next refusal", async () => {
		await refuse();
		expect(groupsNotSyncedSinceRestored(f.store.db)).toEqual([]);
		await f.setEnabled("team-a", true);
		await f.refresh(ONE_GROUP);
		expect(groupsNotSyncedSinceRestored(f.store.db)).toEqual(["team-a"]);
		await refuse();
		expect(groupsNotSyncedSinceRestored(f.store.db)).toEqual([]);
	});

	const generation = () =>
		f.store.db.prepare("SELECT generation FROM scope_membership_removal_state").pluck().get();

	it("lifts by a view with a Space that this device doesn't have yet, without showing it", async () => {
		await f.setSpaceStatus("team-a", "archived");
		await f.refresh(ONE_GROUP);
		await refuse();
		await f.setEnabled("team-a", true);
		// The Space comes back after the ordinary refresh, so that only the view has it.
		f.onNext(LIST, () => f.setSpaceStatus("team-a", "active"));
		await f.refresh(ONE_GROUP);
		expect([f.refusals(), f.shows("team-a")]).toEqual([[], false]);
		await f.refresh(ONE_GROUP);
		expect(f.shows("team-a")).toBe(true);
	});

	it("doesn't drop refreshes when the refusal is gone already", async () => {
		await refuse();
		await f.setEnabled("team-a", true);
		let before: unknown;
		f.onNext(VIEW, () => {
			f.store.db.exec("DELETE FROM space_read_denials");
			before = generation();
		});
		await f.refresh(ONE_GROUP);
		expect(before).toBeTypeOf("number");
		expect(generation()).toBe(before);
	});

	it("keeps the refusal when the refreshes under way can't be dropped", async () => {
		await refuse();
		await f.setEnabled("team-a", true);
		f.store.db.exec(`CREATE TEMP TRIGGER fail BEFORE UPDATE ON main.scope_membership_removal_state
			BEGIN SELECT RAISE(ABORT, 'no'); END`);
		await f.refresh(ONE_GROUP);
		expect(f.refusals()).toEqual([REFUSED]);
	});

	it.each(["while the group refuses", "after the lift"])(
		"doesn't show a memory whose deletion arrives %s",
		async (when) => {
			await refuse();
			const { db, deviceId } = f.store;
			const later = "2026-12-02T00:00:00.000Z";
			const deletion: ReplicationOp = {
				op_id: "delete-1",
				entity_type: "memory_item",
				entity_id: "received-team-a",
				op_type: "delete",
				payload_json: null,
				clock_rev: 2,
				clock_updated_at: later,
				clock_device_id: "another-device",
				device_id: "another-device",
				created_at: later,
				scope_id: spaceOf("team-a"),
			};
			const arrive = () =>
				expect(
					applyReplicationOps(
						db,
						[deletion],
						deviceId,
						undefined,
						pairedSender(db, "another-device"),
					),
				).toMatchObject({ applied: 1 });
			if (when === "while the group refuses") arrive();
			await f.setEnabled("team-a", true);
			await f.refresh(ONE_GROUP);
			expect(f.refusals()).toEqual([]);
			if (when === "after the lift") arrive();
			expect(f.store.recent(10).map(({ title }) => title)).toEqual(["From team-b"]);
		},
	);
});

describe("a refresh that was asked before access changed", () => {
	const ADDRESSES = [
		["the same address", {}],
		["another address of the coordinator", { url: OTHER_ADDRESS }],
	] as const;

	it.each(ADDRESSES)("can't bring access back after a lift, through %s", async (_, settings) => {
		await refuse();
		await f.setEnabled("team-a", true);
		await f.setSpaceStatus("team-a", "archived");
		expect((await f.refresh(ONE_GROUP)).status).toBe("refreshed");
		await refuseAgain();
		await f.setSpaceStatus("team-a", "active");

		await delayed(
			MEMBERS,
			async () => {
				await f.setSpaceStatus("team-a", "archived");
				await f.refresh(ONE_GROUP);
				expect(f.refusals()).toEqual([]);
			},
			settings,
		);

		expect(f.shows("team-a")).toBe(false);
	});

	/** A refusal that comes and stays while the Space is archived. */
	async function refuseAgain() {
		await f.setEnabled("team-a", false);
		await f.refresh(ONE_GROUP);
		expect(f.refusals()).toEqual([REFUSED]);
		await f.setEnabled("team-a", true);
	}

	it.each(ADDRESSES)("can't bring access back after a refusal, through %s", async (_, settings) => {
		await delayed(
			MEMBERS,
			async () => {
				await f.setEnabled("team-a", false);
				await f.refresh(ONE_GROUP);
				expect(f.refusals()).toEqual([REFUSED]);
			},
			settings,
		);
		expect(f.shows("team-a")).toBe(false);
	});

	it("can't bring access back from another process, also when the clock goes back", async () => {
		await refuse();
		await f.setEnabled("team-a", true);
		const other = new MemoryStore(f.dbPath, { keysDir: f.keysDir });
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
		await delayed(
			MEMBERS,
			async () => {
				await f.setSpaceStatus("team-a", "archived");
				vi.setSystemTime(Date.now() - 60_000);
				const config = readCoordinatorSyncConfig({
					sync_coordinator_url: COORDINATOR,
					sync_coordinator_groups: ["team-a"],
				});
				const { keysDir, dbPath } = f;
				await refreshConfiguredScopeMembershipCache(other.db, config, { keysDir, dbPath });
				expect(f.refusals()).toEqual([]);
			},
			{ url: OTHER_ADDRESS },
		);
		vi.useRealTimers();
		other.close();
		expect(f.shows("team-a")).toBe(false);
	});

	it("can't bring it back after a second refusal either", async () => {
		await refuse();
		await f.setEnabled("team-a", true);
		await delayed(
			MEMBERS,
			async () => {
				await f.setEnabled("team-a", false);
				await f.refresh(ONE_GROUP);
			},
			{ url: OTHER_ADDRESS },
		);
		expect(f.shows("team-a")).toBe(false);
	});

	it("asks once more at once, so that an end of access isn't lost", async () => {
		await refuse();
		await f.setEnabled("team-a", true);
		// The view confirms the Space. Then the Space ends, another refresh hears of it, and the lift
		// comes first.
		let other: ReturnType<TwoGroups["refresh"]> | undefined;
		f.onNext(VIEW, async () => {
			await f.setSpaceStatus("team-a", "archived");
			const answered = Promise.withResolvers<void>();
			f.onNext(LIST, () => {
				answered.resolve();
				return vi.waitFor(() => expect(f.refusals()).toEqual([]));
			});
			other = f.refresh(ONE_GROUP);
			await answered.promise;
		});
		await f.refresh(ONE_GROUP);
		expect(await other).toMatchObject({ status: "refreshed", groups: [{ scopeCount: 0 }] });
		expect(f.shows("team-a")).toBe(false);
	});

	it("asks only once more, and not after its caller gave up", async () => {
		const refuseMeanwhile = async () => {
			await f.setEnabled("team-b", false);
			await f.refresh({ groups: ["team-b"] });
		};
		f.onNext(MEMBERS, refuseMeanwhile);
		f.onNext(MEMBERS, refuseMeanwhile);
		f.requests.length = 0;
		expect(await f.refresh(ONE_GROUP)).toMatchObject({
			status: "stale",
			groups: [{ error: "Current scope snapshot superseded by an access change." }],
		});
		expect(f.requests.filter((path) => path === `${LIST} team-a`)).toHaveLength(2);
	});
});

describe("overlapping answers about access", () => {
	it("doesn't lift when a refusal is stored while the view is pending", async () => {
		await refuse();
		await f.setEnabled("team-a", true);
		await delayed(VIEW, async () => {
			await f.setEnabled("team-a", false);
			await f.refresh(ONE_GROUP);
		});
		expect(f.refusals()).toEqual([REFUSED]);
	});

	it("doesn't lift by a view when another refresh was stored after it was asked", async () => {
		await refuse();
		await f.setEnabled("team-a", true);
		await delayed(VIEW, () => {
			f.onNext(VIEW, () => new Response(null, { status: 503 }));
			return f.refresh(ONE_GROUP);
		});
		expect(f.refusals()).toEqual([REFUSED]);
	});

	it("lifts once when two views are pending", async () => {
		await refuse();
		await f.setEnabled("team-a", true);
		await delayed(VIEW, () => f.refresh(ONE_GROUP));
		expect([f.refusals(), f.shows("team-a")]).toEqual([[], true]);
	});

	it("asks again when another refresh succeeded before the refusal arrived", async () => {
		await f.setEnabled("team-a", false);
		await delayed(LIST, async () => {
			await f.setEnabled("team-a", true);
			await f.refresh(ONE_GROUP);
		});
		expect([f.refusals(), f.shows("team-a")]).toEqual([[], true]);

		await f.setEnabled("team-a", false);
		await delayed(LIST, async () => {
			await f.setEnabled("team-a", true);
			await f.refresh(ONE_GROUP);
			await f.setEnabled("team-a", false);
		});
		expect(f.refusals()).toEqual([REFUSED]);
	});

	it("stores a refusal that was asked before a lift and arrives after it", async () => {
		await refuse();
		await f.setEnabled("team-a", true);
		// The ordinary refresh was stored, and its view is pending. The device is disabled, a second
		// refresh hears of it, and the lift comes first.
		let other: ReturnType<TwoGroups["refresh"]> | undefined;
		f.onNext(VIEW, async () => {
			await f.setEnabled("team-a", false);
			const answered = Promise.withResolvers<void>();
			f.onNext(LIST, () => {
				answered.resolve();
				return vi.waitFor(() => expect(f.refusals()).toEqual([]));
			});
			other = f.refresh(ONE_GROUP);
			await answered.promise;
		});
		await f.refresh(ONE_GROUP);
		await other;
		expect(f.refusals()).toEqual([REFUSED]);
	});
});
