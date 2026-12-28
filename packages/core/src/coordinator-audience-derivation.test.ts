import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { initializeBaseSchema } from "./better-sqlite-coordinator-store.js";
import {
	type AudienceEnrollment,
	type AudienceSnapshot,
	type CoordinatorAudienceEntry,
	deriveSpaceMembers,
} from "./coordinator-audience-derivation.js";
import { registerAudienceDerivationTests } from "./coordinator-audience-derivation-test-harness.js";
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

describe("SQLite coordinator audience derivation", () => {
	registerAudienceDerivationTests(async (use) => {
		const db = new Database(":memory:");
		try {
			initializeBaseSchema(db);
			await use({
				prefix: "sqlite-audience",
				query: async (sql, ...values) => {
					const statement = db.prepare(sql);
					if (statement.reader) return statement.all(...values);
					statement.run(...values);
					return [];
				},
				batch: async (statements) =>
					db
						.transaction(() =>
							statements.map(({ sql, values }) => ({ results: db.prepare(sql).all(...values) })),
						)
						.deferred(),
			});
		} finally {
			db.close();
		}
	});
});

const COORDINATOR = "coordinator";
const TEAM = "team";
const keyId = await ed25519KeyIdForRevocation(CANONICAL_PUBLIC_KEY);
const keyFingerprint = fingerprintPublicKey(CANONICAL_PUBLIC_KEY);

function enrollment(deviceId: string, change: Partial<AudienceEnrollment> = {}) {
	return {
		deviceId,
		identityId: "person-0",
		enabled: 1,
		keyId,
		publicKey: CANONICAL_PUBLIC_KEY,
		keyFingerprint,
		ownerIdentityId: change.identityId ?? "person-0",
		ownerCoordinatorId: COORDINATOR,
		ownerKeyId: keyId,
		ownershipBindingId: `${deviceId}-record`,
		keyRefused: 0,
		removedBefore: 0,
		...change,
	} satisfies AudienceEnrollment;
}

function evidence(change: Partial<AudienceSnapshot> = {}): AudienceSnapshot {
	return {
		scopeId: "space",
		groupId: "group",
		coordinatorId: COORDINATOR,
		enrollments: [],
		ledgerIdentityIds: ["person-0", "person-1"],
		refusedDeviceIds: [],
		teams: [],
		members: [],
		unenrolledOwners: [],
		...change,
	};
}

const entryFor = (deviceId: string): CoordinatorAudienceEntry => ({
	kind: "device",
	deviceId,
	keyFingerprint,
	ownershipBindingId: null,
});

const flag = gen.int({ min: 0, max: 1 });
const devices = gen.array(
	gen.record({
		person: flag,
		enabled: flag,
		keyRefused: flag,
		refused: gen.constantFrom("no", "no", "space", "team"),
		membership: gen.constantFrom("none", "active", "revoked"),
		named: gen.bool(),
		choice: gen.constantFrom("none", "included", "excluded"),
	}),
	{ maxLength: 8 },
);
const audienceShape = gen.record({
	identity: gen.bool(),
	team: gen.bool(),
	mode: gen.constantFrom("person_all_devices", "reviewed_allowlist"),
	teamPersonRemoved: gen.bool(),
});

propTest(
	"admits exactly the devices an entry allows and no rule refuses",
	{ maxRuns: 300, failureDir: ".tmp/tear-failures" },
	property(gen.tuple(devices, audienceShape), async ([specs, shape]) => {
		const all = specs.map((spec, index) => ({ ...spec, id: `device-${index}` }));
		const snapshot = evidence({
			enrollments: all.map(({ id, person, enabled, keyRefused }) =>
				enrollment(id, { identityId: `person-${person}`, enabled, keyRefused }),
			),
			refusedDeviceIds: all.filter(({ refused }) => refused === "space").map(({ id }) => id),
			members: all.flatMap(({ id, membership }) =>
				membership === "none"
					? []
					: [{ deviceId: id, status: membership, current: true, sameSource: true }],
			),
			teams: [
				{
					teamId: TEAM,
					revision: 1,
					deviceMode: shape.mode,
					memberIdentityIds: ["person-1"],
					removedIdentityIds: shape.teamPersonRemoved ? ["person-1"] : [],
					deniedDeviceIds: all.filter(({ refused }) => refused === "team").map(({ id }) => id),
					deviceChoices: all.flatMap(({ id, choice }) =>
						choice === "none"
							? []
							: [
									{
										deviceId: id,
										ownershipBindingId: `${id}-record`,
										keyFingerprint,
										decision: choice,
									},
								],
					),
				},
			],
		});
		const audience: CoordinatorAudienceEntry[] = [
			...all.filter(({ named }) => named).map(({ id }) => entryFor(id)),
			...(shape.identity ? [{ kind: "identity" as const, identityId: "person-0" }] : []),
			...(shape.team ? [{ kind: "team" as const, teamId: TEAM }] : []),
		];

		const result = await deriveSpaceMembers(snapshot, audience);

		const refusedByTeam = (spec: (typeof all)[number]) =>
			shape.team &&
			(spec.refused === "team" ||
				spec.choice === "excluded" ||
				(spec.choice === "none" && spec.person === 1 && shape.mode === "reviewed_allowlist"));
		const throughTeam = (spec: (typeof all)[number]) =>
			shape.team && !shape.teamPersonRemoved && spec.person === 1;
		const allowed = all.filter(
			(spec) =>
				spec.keyRefused === 0 &&
				spec.refused !== "space" &&
				!refusedByTeam(spec) &&
				(spec.named || (shape.identity && spec.person === 0) || throughTeam(spec)),
		);
		const ids = (list: typeof all) => list.map(({ id }) => id);
		const active = all.filter(({ membership }) => membership === "active");
		const lost = active.filter((spec) => !allowed.includes(spec));
		const lostAccess = lost.flatMap((spec) => {
			const reason = (entryKind: string, entryId: string, why: string) => ({
				deviceId: spec.id,
				entryKind,
				entryId,
				reason: why,
				permanent:
					why === "device_refused" || (shape.team && shape.teamPersonRemoved && spec.person === 1),
			});
			const naming = [
				...(spec.named ? [["device", spec.id] as const] : []),
				...(shape.identity && spec.person === 0 ? [["identity", "person-0"] as const] : []),
				...(throughTeam(spec) ? [["team", TEAM] as const] : []),
			];
			if (naming.length === 0) return [];
			if (
				spec.keyRefused === 1 ||
				spec.refused === "space" ||
				(shape.team && spec.refused === "team")
			)
				return naming.map(([kind, id]) => reason(kind, id, "device_refused"));
			const why = spec.choice === "excluded" ? "device_excluded" : "device_not_reviewed";
			return [reason("team", TEAM, why)];
		});
		expect(result).toEqual({
			kind: "complete",
			lostAccess,
			needsReview: [],
			gains: ids(allowed.filter((spec) => spec.membership === "none" && spec.enabled === 1)),
			loses: ids(lost),
			unchanged: ids(active.filter((spec) => allowed.includes(spec))),
			staysRemoved: ids(
				allowed.filter((spec) => spec.membership === "revoked" && spec.enabled === 1),
			),
		});
	}),
);

const reviewTeams = ["team-0", "team-1", "team-2"];
const perTeam = gen.record({
	mode: gen.constantFrom("reviewed_allowlist", "reviewed_allowlist", "person_all_devices"),
	listed: gen.constantFrom(true, true, false),
	personRemoved: gen.constantFrom(false, false, false, true),
});
const reviewDevices = gen.array(
	gen.record({
		person: flag,
		enabled: flag,
		refused: gen.constantFrom(false, false, false, true),
		membership: gen.constantFrom("active", "active", "none", "revoked"),
		named: gen.bool(),
		isNew: gen.bool(),
		choices: gen.array(gen.constantFrom("none", "none", "included", "excluded", "denied"), {
			minLength: 3,
			maxLength: 3,
		}),
	}),
	{ maxLength: 5 },
);

propTest(
	"a new review keeps a membership only against Teams that haven't reviewed the device",
	{ maxRuns: 500, failureDir: ".tmp/tear-failures" },
	property(
		gen.tuple(reviewDevices, gen.array(perTeam, { minLength: 3, maxLength: 3 })),
		async ([specs, shapes]) => {
			const all = specs.map((spec, index) => ({ ...spec, id: `device-${index}` }));
			const snapshot = evidence({
				enrollments: all.map(({ id, person, enabled }) =>
					enrollment(id, { identityId: `person-${person}`, enabled }),
				),
				refusedDeviceIds: all.filter(({ refused }) => refused).map(({ id }) => id),
				members: all.flatMap(({ id, membership }) =>
					membership === "none"
						? []
						: [{ deviceId: id, status: membership, current: true, sameSource: true }],
				),
				teams: shapes.map((shape, index) => ({
					teamId: `team-${index}`,
					revision: 1,
					deviceMode: shape.mode,
					memberIdentityIds: shape.listed ? ["person-1"] : [],
					removedIdentityIds: shape.personRemoved ? ["person-1"] : [],
					deniedDeviceIds: all
						.filter(({ choices }) => choices[index] === "denied")
						.map(({ id }) => id),
					deviceChoices: all.flatMap(({ id, choices }) => {
						const decision = choices[index];
						if (decision !== "included" && decision !== "excluded") return [];
						return [{ deviceId: id, ownershipBindingId: `${id}-record`, keyFingerprint, decision }];
					}),
				})),
			});
			const audience: CoordinatorAudienceEntry[] = [
				...all.filter(({ named }) => named).map(({ id }) => entryFor(id)),
				...reviewTeams.map((teamId) => ({ kind: "team" as const, teamId })),
			];
			const added = all.filter(({ isNew, choices }) => isNew && choices[0] === "included");
			const deviceIds = new Set(added.map(({ id }) => id));

			const without = await deriveSpaceMembers(snapshot, audience);
			const reviews = { teamId: "team-0", deviceIds };
			const result = await deriveSpaceMembers(snapshot, audience, undefined, reviews);

			if (result.kind !== "complete" || without.kind !== "complete")
				throw new Error("The evidence of this test is complete.");
			const [edited] = shapes;
			const kept = added.filter(
				(spec) =>
					spec.membership === "active" &&
					!spec.refused &&
					spec.person === 1 &&
					edited?.mode === "reviewed_allowlist" &&
					edited.listed &&
					!shapes.some(({ personRemoved }) => personRemoved) &&
					!spec.choices.some((choice) => choice === "denied" || choice === "excluded"),
			);
			const waitsFor = ({ choices }: (typeof all)[number]) =>
				reviewTeams.filter((_team, index) => {
					const shape = shapes[index];
					return shape?.listed && shape.mode === "reviewed_allowlist" && choices[index] === "none";
				});
			const needsReview = kept.flatMap((spec) =>
				waitsFor(spec).map((teamId) => ({ deviceId: spec.id, teamId })),
			);
			const keeps = new Set(needsReview.map(({ deviceId }) => deviceId));
			expect(result).toEqual({
				...without,
				loses: without.loses.filter((id) => !keeps.has(id)),
				lostAccess: without.lostAccess.filter(({ deviceId }) => !keeps.has(deviceId)),
				unchanged: [...without.unchanged, ...keeps].sort(),
				needsReview,
			});
			for (const id of keeps) expect(without.loses).toContain(id);
		},
	),
);

const twice = <Item>(item: Item) => [item, item];
const member = { deviceId: "device-0", status: "active", current: true, sameSource: true } as const;
const team = {
	teamId: TEAM,
	revision: 1,
	deviceMode: "person_all_devices",
	memberIdentityIds: ["person-0"],
	removedIdentityIds: [],
	deniedDeviceIds: [],
	deviceChoices: [],
} as const;

it.each<[string, Partial<AudienceSnapshot>]>([
	["a repeated enrollment", { enrollments: twice(enrollment("device-0")) }],
	["a repeated member", { enrollments: [enrollment("device-0")], members: twice(member) }],
	["a repeated Team", { teams: twice(team) }],
	["an unknown key state", { enrollments: [enrollment("device-0", { keyRefused: 2 })] }],
	["an unknown membership state", { members: [{ ...member, status: "held" as never }] }],
	["an invalid refusal", { refusedDeviceIds: [""] }],
	["an invalid boundary", { coordinatorId: "" }],
])("returns no lists for evidence with %s", async (_name, change) => {
	expect(await deriveSpaceMembers(evidence(change), [])).toEqual({
		kind: "unavailable",
		problem: "evidence_incomplete",
		subjectId: null,
	});
});

it.each([
	["revision", { revision: 0 }],
	["device mode", { deviceMode: "everyone" as never }],
	["member", { memberIdentityIds: [""] }],
	["removal", { removedIdentityIds: [""] }],
	["denial", { deniedDeviceIds: null as never }],
	["choice", { deviceChoices: [{ ...entryFor("device-0"), decision: "maybe" } as never] }],
])("fails for a Team with an invalid %s", async (_name, change) => {
	const snapshot = evidence({ teams: [{ ...team, ...change }] });
	expect(await deriveSpaceMembers(snapshot, [{ kind: "team", teamId: TEAM }])).toEqual({
		kind: "unavailable",
		problem: "team_unavailable",
		subjectId: TEAM,
	});
});

it("fails for a device with no stored key ID, which a block by key could not match", async () => {
	const snapshot = evidence({ enrollments: [enrollment("device-0", { keyId: null })] });
	expect(await deriveSpaceMembers(snapshot, [entryFor("device-0")])).toEqual({
		kind: "unavailable",
		problem: "device_key_unverified",
		subjectId: "device-0",
	});
});

it("refuses an entry of an unknown kind", async () => {
	const entry = { kind: "device_group", deviceGroupId: "machines" } as never;
	expect(await deriveSpaceMembers(evidence(), [entry])).toEqual({
		kind: "unavailable",
		problem: "entry_invalid",
		subjectId: null,
	});
});
