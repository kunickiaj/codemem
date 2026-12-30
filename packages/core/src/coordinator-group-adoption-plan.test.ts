import { Buffer } from "node:buffer";
import { beforeAll, describe, expect, it } from "vitest";
import type { ExportedTeam, RefusalExport } from "./adoption-refusal-export.js";
import {
	type AudienceEnrollment,
	type AudienceMember,
	deriveSpaceMembers,
} from "./coordinator-audience-derivation.js";
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import {
	ADOPTION_LIMITS,
	type AdoptionInput,
	type AdoptionPlan,
	type AdoptionSnapshot,
	type AdoptionSpace,
	NAMED_SPACES,
	planGroupAdoption,
} from "./coordinator-group-adoption-plan.js";
import type { ScopeRefusalReason } from "./scope-refusal.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

const GROUP = "group-a";
const COORDINATOR = "https://coordinator.example.test";
const SPACE = "space-a";
const TEAM = "team-a";
const OLD_KEY = "a".repeat(64);
const IDS = ["laptop", "desktop", "phone", "tablet"] as const;

const devices = new Map<string, AudienceEnrollment>();

/** Each device belongs to its own person, who has an ownership record. */
beforeAll(async () => {
	for (const [index, deviceId] of IDS.entries()) {
		const header = Buffer.from("0000000b7373682d6564323535313900000020", "hex");
		const key = Buffer.concat([header, Buffer.alloc(32, index + 1)]).toString("base64");
		const publicKey = `ssh-ed25519 ${key} synthetic`;
		const keyId = await ed25519KeyIdForRevocation(publicKey);
		const identityId = `person-${deviceId}`;
		devices.set(deviceId, {
			deviceId,
			identityId,
			enabled: 1,
			keyId,
			publicKey,
			keyFingerprint: fingerprintPublicKey(publicKey),
			ownerIdentityId: identityId,
			ownerCoordinatorId: COORDINATOR,
			ownerKeyId: keyId,
			ownershipBindingId: `binding-${deviceId}`,
			keyRefused: 0,
			removedBefore: 0,
		});
	}
});

function enrolled(deviceId: string, changes: Partial<AudienceEnrollment> = {}): AudienceEnrollment {
	const row = devices.get(deviceId);
	if (!row) throw new Error(`Unknown device ${deviceId}`);
	return { ...row, ...changes };
}

const entry = (deviceId: string) => {
	const { keyFingerprint, ownershipBindingId } = enrolled(deviceId);
	return { kind: "device", deviceId, keyFingerprint, ownershipBindingId };
};

const SOURCE = {
	groupId: GROUP,
	coordinatorId: COORDINATOR,
	manifestIssuerDeviceId: null,
	manifestHash: null,
};

const member = (deviceId: string, changes: Partial<AudienceMember> = {}) => ({
	deviceId,
	status: "active" as const,
	current: true,
	membershipEpoch: 1,
	source: SOURCE,
	...changes,
});

const space = (changes: Partial<AdoptionSpace> = {}): AdoptionSpace => ({
	scopeId: SPACE,
	source: SOURCE,
	coordinatorId: COORDINATOR,
	membershipEpoch: 1,
	deniedDeviceIds: [],
	members: [member("laptop"), member("desktop")],
	...changes,
});

const team = (changes: Partial<AdoptionSnapshot["teams"][number]> = {}) => ({
	teamId: TEAM,
	groupId: GROUP,
	removedIdentityIds: [],
	deniedDeviceIds: [],
	...changes,
});

const snapshot = (changes: Partial<AdoptionSnapshot> = {}): AdoptionSnapshot => ({
	groupId: GROUP,
	coordinatorId: COORDINATOR,
	enrollments: IDS.map((deviceId) => enrolled(deviceId)),
	refusedDeviceIds: [],
	ledgerIdentityIds: IDS.map((deviceId) => `person-${deviceId}`),
	spaces: [space()],
	archivedSpaces: 0,
	teams: [team()],
	newestRemoval: 0,
	...changes,
});

const exportedTeam = (changes: Partial<ExportedTeam> = {}): ExportedTeam => ({
	teamId: TEAM,
	state: "active",
	group: "this_group",
	deviceMode: "reviewed_allowlist",
	memberIdentityIds: [],
	removedIdentityIds: [],
	choices: [],
	permanentRefusals: [],
	...changes,
});

const refuses = (deviceId: string, ...reasons: ScopeRefusalReason[]) =>
	reasons.map((reason) => ({ deviceId, reason, teamId: TEAM }));

const exported = (
	refusals: ReturnType<typeof refuses> = [],
	changes: Partial<RefusalExport> = {},
): RefusalExport => ({
	version: 1,
	coordinatorId: COORDINATOR,
	groupId: GROUP,
	deviceId: "admin-1",
	exportedAt: "2026-10-01T00:00:00.000Z",
	spaces: [{ scopeId: SPACE, refusals }],
	teams: [],
	...changes,
});

const plan = (
	changes: Partial<AdoptionSnapshot> = {},
	exports: readonly RefusalExport[] = [exported()],
): Promise<AdoptionPlan> => planGroupAdoption({ snapshot: snapshot(changes), exports });

const onlySpace = ({ spaces }: AdoptionPlan) => {
	const [found] = spaces;
	if (!found) throw new Error("The plan has no Space.");
	return found;
};

describe("who keeps a Space", () => {
	it("keeps every device that has access, with its key and ownership record", async () => {
		const result = await plan({
			enrollments: [
				enrolled("laptop"),
				enrolled("desktop", { ownershipBindingId: null, ownerIdentityId: null }),
				enrolled("phone"),
			],
			spaces: [
				space({
					members: [member("laptop"), member("desktop"), member("phone", { status: "revoked" })],
				}),
			],
		});

		expect(result.stops).toEqual([]);
		expect(onlySpace(result)).toEqual({
			scopeId: SPACE,
			entries: [{ ...entry("desktop"), ownershipBindingId: null }, entry("laptop")],
			endings: [],
			deniedForGood: [],
			waitingForReview: [],
		});
	});

	it("keeps a device that is turned off, as an audience does", async () => {
		const result = await plan({
			enrollments: [enrolled("laptop", { enabled: 0 }), enrolled("desktop")],
		});

		expect(onlySpace(result).entries).toHaveLength(2);
	});

	it.each<[why: string, reason: string, changes: () => Partial<AdoptionSnapshot>]>([
		["is blocked or removed", "refused_by_coordinator", () => ({ refusedDeviceIds: ["laptop"] })],
		[
			"has a blocked key",
			"refused_by_coordinator",
			() => ({ enrollments: [enrolled("laptop", { keyRefused: 1 }), enrolled("desktop")] }),
		],
		[
			"is denied for the Space",
			"refused_by_coordinator",
			() => ({ spaces: [space({ deniedDeviceIds: ["laptop"] })] }),
		],
		["isn't enrolled any more", "not_enrolled", () => ({ enrollments: [enrolled("desktop")] })],
		[
			"has a membership that is out of date",
			"membership_out_of_date",
			() => ({
				spaces: [space({ members: [member("laptop", { current: false }), member("desktop")] })],
			}),
		],
	])("ends the membership of a device that %s", async (_why, reason, changes) => {
		const result = await plan(changes());

		expect(result.stops).toEqual([]);
		expect(onlySpace(result)).toMatchObject({
			entries: [entry("desktop")],
			endings: [{ deviceId: "laptop", reason, teamIds: [] }],
			deniedForGood: [],
		});
	});
});

describe("what an admin device's refusal does", () => {
	it.each<ScopeRefusalReason>(["left_out_by_recovery", "left_out_by_setup"])(
		"ends and denies a device for %s, and denies one without a membership",
		async (reason) => {
			const refusals = [...refuses("laptop", reason), ...refuses("gone", reason)];
			const result = await plan({}, [exported(refusals)]);

			expect(onlySpace(result)).toMatchObject({
				entries: [entry("desktop")],
				endings: [{ deviceId: "laptop", reason, teamIds: [TEAM] }],
				deniedForGood: ["gone", "laptop"],
			});
		},
	);

	it("doesn't deny a device again that has a denial for the Space", async () => {
		const result = await plan({ spaces: [space({ deniedDeviceIds: ["laptop"] })] }, [
			exported(refuses("laptop", "left_out_by_setup")),
		]);

		expect(onlySpace(result).deniedForGood).toEqual([]);
	});

	it.each<ScopeRefusalReason>(["excluded", "person_removed", "no_other_access"])(
		"ends access for %s without a permanent denial",
		async (reason) => {
			const result = await plan({}, [exported(refuses("laptop", reason))]);

			expect(result.stops).toEqual([]);
			expect(onlySpace(result)).toMatchObject({
				entries: [entry("desktop")],
				endings: [{ deviceId: "laptop", reason, teamIds: [TEAM] }],
				deniedForGood: [],
			});
		},
	);

	it.each<ScopeRefusalReason>([
		"ending_unfinished",
		"team_held",
		"team_in_conflict",
		"not_reviewed",
	])("stops for %s only when the device has access", async (reason) => {
		const refusals = ["laptop", "phone", "tablet"].flatMap((id) => refuses(id, reason));
		const result = await plan({ refusedDeviceIds: ["tablet"] }, [exported(refusals)]);

		expect(result.stops).toEqual([
			{
				kind: "access_undecided",
				scopeId: SPACE,
				deviceId: "laptop",
				reason,
				teamIds: [TEAM],
			},
		]);
		expect(onlySpace(result)).toMatchObject({
			entries: [entry("desktop")],
			endings: [],
			deniedForGood: [],
			waitingForReview: reason === "not_reviewed" ? ["phone"] : [],
		});
	});

	it.each<[ScopeRefusalReason, ...ScopeRefusalReason[]]>([
		["left_out_by_setup", "excluded", "not_reviewed", "ending_unfinished"],
		["excluded", "not_reviewed", "no_other_access"],
	])("ends access for %s whatever else is undecided", async (reason, ...others) => {
		const result = await plan({}, [
			exported(refuses("laptop", ...others)),
			exported(refuses("laptop", reason), { deviceId: "admin-2" }),
		]);

		expect(result.stops).toEqual([]);
		expect(onlySpace(result).endings).toMatchObject([{ deviceId: "laptop", reason }]);
	});

	it("waits for a review that could still save the access", async () => {
		const result = await plan({}, [
			exported(refuses("laptop", "person_removed", "no_other_access", "not_reviewed")),
		]);

		expect(result.stops).toMatchObject([{ kind: "access_undecided", reason: "not_reviewed" }]);
	});

	it("stops for a device whose stored fingerprint isn't its key's", async () => {
		const result = await plan({
			enrollments: [enrolled("laptop", { keyFingerprint: OLD_KEY }), enrolled("desktop")],
		});

		expect(result.stops).toEqual([
			{ kind: "device_key_unverified", scopeId: SPACE, deviceId: "laptop" },
		]);
	});
});

describe("what stops the adoption of a group", () => {
	it("names each problem, and works out every Space anyway", async () => {
		const spaces = [
			space(),
			space({ scopeId: "space-b", coordinatorId: null }),
			space({ scopeId: "space-c", coordinatorId: "coordinator-b" }),
		];
		const result = await plan({ spaces }, [exported()]);

		expect(result.stops).toEqual([
			{
				kind: "spaces_not_checked",
				exportedByDeviceId: "admin-1",
				count: 2,
				scopeIds: ["space-b", "space-c"],
			},
			{ kind: "space_without_coordinator", scopeId: "space-b" },
			{ kind: "space_of_other_coordinator", scopeId: "space-c" },
		]);
		expect(result.spaces.map(({ entries }) => entries.length)).toEqual([2, 2, 2]);
	});

	it("names only the first Spaces that an export lacks, so many exports can't multiply them", async () => {
		const spaces = Array.from({ length: 2_400 }, (_, index) =>
			space({ scopeId: `space-${String(index).padStart(200, "0")}`, members: [] }),
		);
		const exports = Array.from({ length: 50 }, (_, index) =>
			exported([], { deviceId: `admin-${index}`, spaces: [] }),
		);

		const { stops } = await plan({ spaces }, exports);

		expect(stops).toHaveLength(exports.length);
		expect(stops[0]).toEqual({
			kind: "spaces_not_checked",
			exportedByDeviceId: "admin-0",
			count: spaces.length,
			scopeIds: spaces.slice(0, NAMED_SPACES).map(({ scopeId }) => scopeId),
		});
	});

	it("stops without an export, and without the coordinator's own ID", async () => {
		const result = await plan({ coordinatorId: null }, []);

		expect(result.stops).toEqual([{ kind: "coordinator_without_id" }, { kind: "no_export" }]);
	});

	it("stops when an admin device uses another URL than the coordinator's own ID", async () => {
		const coordinatorId = "http://coordinator.example.test";
		const other = exported([], { deviceId: "admin-2", coordinatorId });

		expect((await plan({}, [exported(), other])).stops).toEqual([
			{ kind: "exported_for_other_coordinator", exportedByDeviceId: "admin-2", coordinatorId },
		]);
	});

	it.each<[stop: string, changes: Partial<ExportedTeam>, bound: Partial<AdoptionSnapshot>]>([
		["team_held", { state: "held" }, {}],
		["team_quarantined", { state: "quarantined" }, {}],
		["team_in_conflict", { group: "conflict" }, {}],
		["team_in_conflict", {}, { teams: [team({ groupId: "group-b" })] }],
		[
			"team_not_bound",
			{
				group: "none",
				permanentRefusals: [
					{ deviceId: "phone", keyFingerprint: OLD_KEY, reason: "left_out_by_setup" },
				],
			},
			{ teams: [] },
		],
	])("reports %s", async (kind, changes, bound) => {
		const result = await plan(bound, [exported([], { teams: [exportedTeam(changes)] })]);

		expect(result.stops).toEqual([{ kind, teamId: TEAM }]);
	});

	it("leaves out a Team that no record ties to the group", async () => {
		const other = exportedTeam({ group: "none", state: "held" });
		const result = await plan({ teams: [] }, [exported([], { teams: [other] })]);

		expect(result).toMatchObject({ stops: [], teams: [] });
	});

	it("stops above the number of memberships that one adoption may read", async () => {
		const members = Array.from({ length: ADOPTION_LIMITS.memberships + 1 }, (_, index) =>
			member(`gone-${index}`),
		);
		const result = await plan({ spaces: [space({ members })] });

		expect(result.stops).toEqual([
			{ kind: "too_large", what: "memberships", count: members.length, limit: 10_000 },
		]);
	});
});

const onlyTeam = ({ teams }: AdoptionPlan) => teams[0];

/** As it is stored for a device that the coordinator can't tie to a person. */
const exclusionOf = (deviceId: string) => ({
	deviceId,
	keyFingerprint: "0".repeat(64),
	ownershipBindingId: "no-ownership-record",
	decision: "excluded",
});

describe("exclusions from a Team", () => {
	it.each([
		["has no ownership record", { ownershipBindingId: null, ownerIdentityId: null }],
		["belongs to another coordinator's record", { ownerCoordinatorId: "coordinator-b" }],
		["has a key that doesn't match its record", { keyFingerprint: OLD_KEY }],
	])("keeps an exclusion of a device that %s, on any admin device", async (_what, changes) => {
		const choice = (decision: "included" | "excluded") => [{ deviceId: "laptop", decision }];
		const enrollments = [enrolled("laptop", changes), enrolled("desktop")];
		const result = await plan({ enrollments, spaces: [] }, [
			exported([], { spaces: [], teams: [exportedTeam({ choices: choice("included") })] }),
			exported([], {
				deviceId: "admin-2",
				spaces: [],
				teams: [exportedTeam({ state: "inactive", choices: choice("excluded") })],
			}),
		]);

		expect(result.stops).toEqual([]);
		expect(onlyTeam(result)).toMatchObject({
			contents: { deviceChoices: [exclusionOf("laptop")] },
			reviewsLeftOff: [],
		});
	});

	it("stops when a Team would have more choices than an edit can hold", async () => {
		const excluded = (count: number) => {
			const choices = Array.from({ length: count }, (_, index) => ({
				deviceId: `gone-${index}`,
				decision: "excluded" as const,
			}));
			return [exported([], { teams: [exportedTeam({ choices })] })];
		};

		expect((await plan({}, excluded(500))).stops).toEqual([]);
		expect((await plan({}, excluded(501))).stops).toEqual([
			{ kind: "too_large", what: "reviews", count: 501, limit: 500 },
		]);
	});
});

describe("the Teams' rosters", () => {
	it("puts people with an ownership record on the roster, and lists the others", async () => {
		const exports = [
			exported([], {
				teams: [
					exportedTeam({
						// An export lists a removed person only among the removed people.
						memberIdentityIds: ["person-laptop", "person-unknown", "person-gone"],
						removedIdentityIds: ["person-phone"],
						choices: [
							{ deviceId: "laptop", decision: "included" },
							{ deviceId: "gone", decision: "excluded" },
							{ deviceId: "desktop", decision: "included" },
						],
					}),
				],
			}),
		];
		const teams = [team({ removedIdentityIds: ["person-gone"] })];
		const enrollments = [
			enrolled("laptop"),
			enrolled("desktop", { ownerCoordinatorId: "coordinator-b" }),
		];
		const { keyFingerprint, ownershipBindingId } = enrolled("laptop");

		expect(onlyTeam(await plan({ teams, enrollments }, exports))).toEqual({
			teamId: TEAM,
			contents: {
				deviceMode: "reviewed_allowlist",
				memberIdentityIds: ["person-gone", "person-laptop"],
				deviceChoices: [
					exclusionOf("gone"),
					{ deviceId: "laptop", keyFingerprint, ownershipBindingId, decision: "included" },
				],
			},
			withoutRoster: null,
			peopleLeftOff: [
				{ identityId: "person-phone", reason: "removal_not_recorded" },
				{ identityId: "person-unknown", reason: "no_ownership_record" },
			],
			reviewsLeftOff: ["desktop"],
			deniedForGood: [],
		});
	});

	it("takes the stricter record when two admin devices disagree", async () => {
		const included = { deviceId: "laptop", decision: "included" } as const;
		const excluded = { deviceId: "laptop", decision: "excluded" } as const;
		const result = await plan({}, [
			exported([], {
				teams: [
					exportedTeam({
						deviceMode: "person_all_devices",
						memberIdentityIds: ["person-laptop"],
						choices: [included],
					}),
				],
			}),
			exported([], {
				deviceId: "admin-2",
				teams: [exportedTeam({ removedIdentityIds: ["person-laptop"], choices: [excluded] })],
			}),
		]);

		expect(onlyTeam(result)?.contents).toMatchObject({
			deviceMode: "reviewed_allowlist",
			memberIdentityIds: [],
			deviceChoices: [excluded],
		});
	});

	it("keeps a permanent refusal with the key it was made for, once", async () => {
		const refusal = (deviceId: string) => ({
			deviceId,
			keyFingerprint: OLD_KEY,
			reason: "left_out_by_recovery" as const,
		});
		const teams = [exportedTeam({ permanentRefusals: [refusal("phone"), refusal("tablet")] })];
		const result = await plan({ teams: [team({ deniedDeviceIds: ["tablet"] })] }, [
			exported([], { teams }),
			exported([], { deviceId: "admin-2", teams }),
		]);

		expect(onlyTeam(result)?.deniedForGood).toEqual([
			{ deviceId: "phone", keyFingerprint: OLD_KEY },
		]);
	});

	it("keeps one refusal for a device that was refused with several keys", async () => {
		const refusing = (key: string) =>
			exportedTeam({
				permanentRefusals: [
					{ deviceId: "phone", keyFingerprint: key.repeat(64), reason: "left_out_by_recovery" },
				],
			});
		const result = await plan({ teams: [team()] }, [
			exported([], { teams: [refusing("2")] }),
			exported([], { deviceId: "admin-2", teams: [refusing("1")] }),
		]);

		expect(onlyTeam(result)?.deniedForGood).toEqual([
			{ deviceId: "phone", keyFingerprint: "1".repeat(64) },
		]);
	});

	it.each<[why: string, teams: ExportedTeam[], bound: Partial<AdoptionSnapshot>]>([
		["no_records", [], {}],
		["not_active", [exportedTeam({ state: "inactive" })], {}],
		["not_bound", [exportedTeam()], { teams: [] }],
	])("says why a Team gets no roster: %s", async (withoutRoster, teams, bound) => {
		const result = await plan(bound, [exported([], { teams })]);

		expect(result.stops).toEqual([]);
		expect(onlyTeam(result)).toMatchObject({ contents: null, withoutRoster });
	});
});

describe("the digest", () => {
	const input = (): AdoptionInput => ({
		snapshot: snapshot({
			spaces: [space({ deniedDeviceIds: ["tablet"] }), space({ scopeId: "space-b" })],
			teams: [team({ removedIdentityIds: ["person-tablet"], deniedDeviceIds: ["phone"] })],
			refusedDeviceIds: ["gone"],
		}),
		exports: [
			exported([...refuses("phone", "excluded"), ...refuses("tablet", "excluded")], {
				teams: [
					exportedTeam({
						memberIdentityIds: ["person-laptop"],
						removedIdentityIds: ["person-phone"],
						choices: [{ deviceId: "laptop", decision: "included" }],
						permanentRefusals: [
							{ deviceId: "phone", keyFingerprint: OLD_KEY, reason: "left_out_by_setup" },
						],
					}),
				],
			}),
		],
	});
	const digestOf = async (value: AdoptionInput) => (await planGroupAdoption(value)).digest;

	/** The input again, once for each value in it, with that value changed. */
	function eachChange(value: unknown): unknown[] {
		if (Array.isArray(value))
			return [
				...value.map((_item, index) => value.toSpliced(index, 1)),
				...value.flatMap((item, index) =>
					eachChange(item).map((changed) => value.with(index, changed)),
				),
			];
		if (value !== null && typeof value === "object")
			return Object.entries(value).flatMap(([key, item]) =>
				key === "exportedAt"
					? []
					: eachChange(item).map((changed) => ({ ...value, [key]: changed })),
			);
		if (typeof value === "string") return [`${value}-changed`];
		if (typeof value === "number") return [value + 1];
		return [typeof value === "boolean" ? !value : "set"];
	}

	it("changes with every single fact that the plan was worked out from", async () => {
		const changes = eachChange(input()) as AdoptionInput[];
		const digests = await Promise.all(changes.map(digestOf));

		expect(changes.length).toBeGreaterThan(100);
		expect(new Set([await digestOf(input()), ...digests]).size).toBe(changes.length + 1);
	});

	it("doesn't depend on the order of the facts or the time of the export", async () => {
		const { snapshot: group, exports } = input();
		const [first] = exports;
		if (!first) throw new Error("The input has no export.");
		const reordered: AdoptionInput = {
			snapshot: {
				...group,
				enrollments: group.enrollments.toReversed(),
				spaces: group.spaces
					.toReversed()
					.map((row) => ({ ...row, members: row.members.toReversed() })),
			},
			exports: [{ ...first, exportedAt: "later", spaces: first.spaces.toReversed() }],
		};

		expect(await digestOf(reordered)).toBe(await digestOf(input()));
	});
});

/** Mulberry32: small, fast and deterministic for a fixed seed. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

const ALL_REASONS: readonly ScopeRefusalReason[] = [
	"ending_unfinished",
	"team_held",
	"team_in_conflict",
	"left_out_by_recovery",
	"left_out_by_setup",
	"excluded",
	"not_reviewed",
	"person_removed",
	"no_other_access",
];

it("never admits a refused device, and leaves an audience that changes nothing", async () => {
	const next = random(0x5eed_2028);
	const some = <T>(items: readonly T[], chance: number) => items.filter(() => next() < chance);
	const seen = { kept: 0, ended: 0, stopped: 0 };
	for (let round = 0; round < 400; round += 1) {
		const members = some([...IDS, "gone"], 0.8).map((deviceId) =>
			member(deviceId, { status: next() < 0.15 ? "revoked" : "active", current: next() < 0.9 }),
		);
		const changes: Partial<AdoptionSnapshot> = {
			enrollments: some(IDS, 0.9).map((deviceId) =>
				enrolled(deviceId, { enabled: next() < 0.8 ? 1 : 0, keyRefused: next() < 0.1 ? 1 : 0 }),
			),
			refusedDeviceIds: some(IDS, 0.1),
			spaces: [space({ members, deniedDeviceIds: some(IDS, 0.1) })],
		};
		const refusals = () =>
			IDS.flatMap((deviceId) => refuses(deviceId, ...some(ALL_REASONS, next() < 0.4 ? 0.2 : 0)));
		const exports = [exported(refusals()), exported(refusals(), { deviceId: "admin-2" })];
		const group = snapshot(changes);

		const result = await planGroupAdoption({ snapshot: group, exports });
		const { entries, endings, deniedForGood } = onlySpace(result);
		const kept = entries.map(({ deviceId }) => deviceId);
		const ended = endings.map(({ deviceId }) => deviceId);
		const stopped = result.stops.flatMap((stop) => ("deviceId" in stop ? [stop.deviceId] : []));
		const refused = exports.flatMap((from) => from.spaces[0]?.refusals ?? []);
		const active = members.filter(({ status }) => status === "active");

		const label = `round ${round}`;
		for (const { deviceId } of refused) expect(kept, label).not.toContain(deviceId);
		expect([...kept, ...ended, ...stopped].sort(), label).toEqual(
			active.map(({ deviceId }) => deviceId).sort(),
		);
		// The next edit of the Space, with the same audience, has nothing to change.
		const after = await deriveSpaceMembers(
			{
				scopeId: SPACE,
				groupId: GROUP,
				coordinatorId: COORDINATOR,
				enrollments: group.enrollments,
				ledgerIdentityIds: group.ledgerIdentityIds,
				refusedDeviceIds: [
					...group.refusedDeviceIds,
					...(group.spaces[0]?.deniedDeviceIds ?? []),
					...deniedForGood,
				],
				teams: [],
				members: active.filter(({ deviceId }) => kept.includes(deviceId)),
				unenrolledOwners: [],
			},
			entries,
		);
		expect(after, label).toMatchObject({
			kind: "complete",
			gains: [],
			loses: [],
			unchanged: kept,
			staysRemoved: [],
		});
		seen.kept += kept.length;
		seen.ended += ended.length;
		seen.stopped += stopped.length;
	}
	expect(Math.min(...Object.values(seen))).toBeGreaterThan(100);
});
