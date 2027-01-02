/**
 * Device pairs that share one device, every direction syncing at the fastest
 * pace a pass allows, against a real relay, real clients and the real quota and
 * admission budget SQL with this Worker's limits. Time for the limits is
 * simulated, so three minutes of traffic run in seconds. The shared device's
 * admission budget, which the schema caps, fits three such pairs in one group
 * and no more.
 */
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createPeerHttpExecutor } from "../../core/src/peer-http-client.js";
import { simulatedRelayPairPacing } from "../../core/src/relay-pair-pacing-test-fixtures.js";
import type { RelayPeerClientOptions } from "../../core/src/relay-peer-client.js";
import {
	disposableIdentity,
	relayClientFixture,
	relayDeadline,
} from "../../core/src/relay-peer-client-test-fixtures.js";
import {
	type RelayQuotaProfile,
	raiseRelayQuota,
	relayQuotaShardProfile,
} from "../../core/src/relay-quota-sqlite.js";
import { relayRealmId } from "../../core/src/relay-service-proof.js";
import { planRelayAdmissionSetup } from "./relay-admission-setup.js";

const MiB = 1024 * 1024;
/** `source` is paired with every other device. Seed 3 signs for the relay service. */
const identities = {
	source: disposableIdentity(1),
	target: disposableIdentity(2),
	third: disposableIdentity(4),
	fourth: disposableIdentity(5),
};
type Device = keyof typeof identities;
const PEERS: readonly Device[] = ["target", "third", "fourth"];
/** A pass waits this long between routes to one peer. */
const PACE_MS = 6000;
const MINUTES = 3;
const LARGE_PAGE = Buffer.from(JSON.stringify({ page: "x".repeat(700 * 1024) }));

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** The quota v0.56.0 stored. Each group a Worker serves got an equal share of the total. */
function storedByV056(groups: number): RelayQuotaProfile {
	const current = relayQuotaShardProfile(groups);
	const device = { ratePerMinute: 120, burst: 16 };
	const share = { ratePerMinute: 120 / groups, burst: 16 / groups };
	return {
		...current,
		control: { service: share, realm: share, device },
		open: {
			...current.open,
			device: { ratePerMinute: 30, burst: 4 },
			pair: { ratePerMinute: 20, burst: 2 },
		},
	};
}

type Budget = readonly [pool: string, audience: string, group: string, rate: number, burst: number];
const bind = (values: readonly (string | number)[]) =>
	Object.fromEntries(values.map((value, index) => [index + 1, value]));

/** The clients' group, and any others the same Worker serves. */
const groupIds = (own: string, groups: number) => [
	own,
	...Array.from({ length: groups - 1 }, (_, other) => `other-${other}`),
];

/** The admission rows v0.56.0 setup wrote. */
const budgetsFromV056 =
	(groups: number) =>
	(
		db: Database.Database,
		namespace: { authorityId: string; relayAudienceId: string; groupId: string },
	): void => {
		const { authorityId, relayAudienceId: audience, groupId } = namespace;
		const pools = ["relay-route", "relay-registration"];
		const rows: Budget[] = [
			["authority", "", "", 240 * groups, 128 * groups],
			["device", "", "", 96, 16],
			["device-registration", "", "", 2, 2],
			...pools.map((pool): Budget => [pool, audience, "", 120 * groups, 64 * groups]),
			...pools.flatMap((pool) =>
				groupIds(groupId, groups).map((group): Budget => [pool, audience, group, 120, 64]),
			),
		];
		const insert = db.prepare(
			"INSERT INTO admission_budget_allocations(authority_id,pool,audience_id,group_id,rate_per_min,burst) VALUES (?1,?2,?3,?4,?5,?6)",
		);
		for (const row of rows) insert.run(bind([authorityId, ...row]));
	};

type Fixture = Awaited<ReturnType<typeof relayClientFixture>>;

/** The quota allowances too empty for one more request, as `purpose scope`. */
function emptyAllowances(f: Fixture, nowMs: number): string[] {
	const rows = f.quotaDb
		.prepare(
			"SELECT DISTINCT purpose || ' ' || scope AS name FROM relay_quota_buckets WHERE MIN(last_capacity, balance + (? - refilled_at_ms) * last_rate) < 60000",
		)
		.all(nowMs) as { name: string }[];
	return rows.map(({ name }) => name);
}

/** What the two admin routes do with `raise_limits`, on the fixture's databases. */
function raiseLimits(f: Fixture, groups: number): void {
	const { authorityId, relayAudienceId, groupId } = f.namespace;
	const realmId = relayRealmId(authorityId, groupId);
	raiseRelayQuota(f.quotaDb, { realmId, profile: relayQuotaShardProfile(groups) });
	const served = groupIds(groupId, groups);
	const allocations = f.budgetDb
		.prepare(
			"SELECT pool, audience_id, group_id, rate_per_min, burst FROM admission_budget_allocations",
		)
		.all() as Parameters<typeof planRelayAdmissionSetup>[1]["allocations"];
	const plan = planRelayAdmissionSetup(
		{ authorityId, audienceId: relayAudienceId, groupIds: served },
		{
			policy: { revision: 1, state: "enabled" },
			audienceState: "enabled",
			realms: new Map(served.map((group) => [group, "enabled"])),
			allocations,
		},
		{ raiseLimits: true },
	);
	if (!plan.ok) throw new Error(plan.error);
	// `budgetDb` holds budgets only, so the preconditions on policy and group
	// rows are left to the D1 tests.
	for (const { sql, values } of plan.value.statements)
		if (sql.includes("UPDATE admission_budget_allocations"))
			f.budgetDb.prepare(sql).run(bind(values));
}

/** Registered devices, each serving a small answer or, every fifth time, a large page. */
async function devices(pairs: number, groups = 1) {
	const peers = PEERS.slice(0, pairs);
	const directions = peers.flatMap((peer): [Device, Device][] => [
		["source", peer],
		[peer, "source"],
	]);
	// The directions take turns, so each one keeps the pace.
	const stepMs = PACE_MS / directions.length;
	const routes = (MINUTES * 60_000) / stepMs;
	const clock = simulatedRelayPairPacing();
	const f = await relayClientFixture(identities, undefined, {
		simulatedPairPacing: clock,
		quotaProfile: storedByV056(groups),
		admissionBudgets: budgetsFromV056(groups),
		routeBytes: 2 * MiB,
		extraDevices: peers
			.filter((peer) => peer !== "target")
			.map((peer) => ({ deviceId: peer, publicKey: identities[peer].expectedPin })),
	});
	cleanups.push(() => f.dispose());
	let served = 0;
	const overrides = (device: Device): Partial<RelayPeerClientOptions> => ({
		deviceId: device,
		localIdentity: identities[device],
		resolvePeerPin: (id) => identities[id as Device]?.expectedPin ?? null,
		onInbound: async (_connection, context) => {
			await context.serve({
				origin: "https://peer.invalid",
				dispatch: async () => ({
					status: 200,
					bodyBytes: served++ % 5 === 0 ? LARGE_PAGE : Buffer.from("{}"),
				}),
			});
		},
	});
	const clients = new Map(
		(["source", ...peers] as const).map((device) => [
			device,
			f.client(device === "target" ? "target" : "source", overrides(device)),
		]),
	);
	for (const client of clients.values()) {
		// The relay allows one address two upgrades at once, then ten a minute.
		clock.advance(PACE_MS);
		await client.connect(new AbortController().signal, relayDeadline());
	}
	const requests = directions.map(([from, to]) => {
		const factory = clients.get(from)?.factory(to, identities[to].expectedPin);
		if (!factory) throw new Error(`No client for ${from}`);
		return createPeerHttpExecutor({ factory });
	});
	/** Opens one route per step and stops at the first one that fails. */
	const sync = async () => {
		for (let route = 0; route < routes; route++) {
			clock.advance(stepMs);
			const request = requests[route % requests.length];
			const status = await request?.("GET", "https://peer.invalid/page").then(
				([code]) => code,
				() => null,
			);
			if (status !== 200) return route;
		}
		return routes;
	};
	return { f, clock, sync, routes, routesPerMinute: routes / MINUTES };
}

describe("relay limits under busy pairs that share a device", () => {
	it.each([
		{ pairs: 2, groups: 1 },
		{ pairs: 3, groups: 1 },
		// Two groups halve each group's control limit.
		{ pairs: 2, groups: 2 },
	])(
		"completes every request for $pairs pairs once an operator has raised the limits, $groups group(s)",
		async ({ pairs, groups }) => {
			// Arrange
			const { f, sync, routes } = await devices(pairs, groups);
			raiseLimits(f, groups);
			// Act
			const completed = await sync();
			// Assert
			expect(completed).toBe(routes);
		},
		60_000,
	);

	it("keeps refusing under the limits a deploy alone leaves in place", async () => {
		// Arrange: this Worker's code, with the rows v0.56.0 stored.
		const { f, clock, sync, routesPerMinute } = await devices(2);
		// Act
		const completed = await sync();
		// Assert: the shared device's open allowance runs out within the first
		// minute. A failure for any other reason leaves it in credit.
		expect(completed).toBeLessThan(routesPerMinute);
		expect(emptyAllowances(f, clock.quotaUtcMs())).toContain("open device");
	}, 60_000);
});
