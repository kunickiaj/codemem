import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import {
	type AdoptionPreviewAnswer,
	CoordinatorAccessEditError,
	isAdoptedCoordinatorGroup,
	MemoryStore,
	RemoteCoordinatorRequestError,
} from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { buildCoordinatorCommand } from "./coordinator.js";

const mocks = vi.hoisted(() => ({
	readConfig: vi.fn(),
	listSpaces: vi.fn(),
	listDevices: vi.fn(),
	preview: vi.fn(),
	refusesOldDevices: vi.fn(),
	commit: vi.fn(),
	record: vi.fn(),
	listRemovals: vi.fn(),
	confirm: vi.fn(),
}));
vi.mock("@codemem/core", async (original) => ({
	...(await original<typeof import("@codemem/core")>()),
	readCodememConfigFile: mocks.readConfig,
	coordinatorListScopesAction: mocks.listSpaces,
	coordinatorListDevicesAction: mocks.listDevices,
	coordinatorPreviewGroupAdoptionAction: mocks.preview,
	readCoordinatorRefusesJobEndings: mocks.refusesOldDevices,
	coordinatorCommitGroupAdoptionAction: mocks.commit,
	coordinatorRecordTeamMemberRemovalAction: mocks.record,
	coordinatorListTeamMemberRemovalsAction: mocks.listRemovals,
}));
vi.mock("@clack/prompts", async (original) => ({
	...(await original<typeof import("@clack/prompts")>()),
	confirm: mocks.confirm,
}));

const URL = "https://coordinator.example.test";
const DEVICE = "device-admin";
const initialExitCode = process.exitCode;
let dir: string;
let stderr: MockInstance<typeof process.stderr.write>;

const ANSWER: AdoptionPreviewAnswer = {
	groupId: "group-a",
	coordinatorId: URL,
	stops: [],
	spaces: [
		{
			scopeId: "space-a",
			entries: [
				{
					kind: "device",
					deviceId: DEVICE,
					keyFingerprint: "a".repeat(64),
					ownershipBindingId: "binding",
				},
			],
			endings: [],
			deniedForGood: [],
			waitingForReview: [],
		},
	],
	teams: [],
	archivedSpaces: 0,
	digest: "d",
	answer: { digest: "d", group_state: "open" },
};

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-adopt-"));
	for (const name of Object.keys(process.env).filter((key) => key.startsWith("CODEMEM_SYNC_")))
		vi.stubEnv(name, undefined);
	vi.stubEnv("CODEMEM_KEYS_DIR", undefined);
	const store = new MemoryStore(join(dir, "mem.sqlite"));
	store.db
		.prepare(
			"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, 'key', 'print', 'then')",
		)
		.run(DEVICE);
	store.close();
	process.exitCode = undefined;
	mocks.readConfig.mockReturnValue({
		sync_coordinator_url: URL,
		sync_coordinator_admin_secret: "fixture-admin-secret",
	});
	mocks.listSpaces.mockResolvedValue([{ scope_id: "space-a", label: "Work", coordinator_id: URL }]);
	mocks.listDevices.mockResolvedValue([{ device_id: DEVICE, display_name: "Desktop" }]);
	mocks.preview.mockReset().mockResolvedValue(ANSWER);
	mocks.refusesOldDevices.mockReset().mockResolvedValue(false);
	mocks.commit.mockReset().mockResolvedValue({ commitId: "commit" });
	mocks.record.mockReset().mockResolvedValue({ status: "created" });
	mocks.listRemovals.mockReset().mockResolvedValue([]);
	mocks.confirm.mockReset().mockResolvedValue(true);
	stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
	process.exitCode = initialExitCode;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

const run = (...options: string[]) =>
	buildCoordinatorCommand().parseAsync(
		["group", "adopt", "group-a", "--db-path", join(dir, "mem.sqlite"), ...options],
		{ from: "user" },
	);

const STREAMS = [process.stdin, process.stdout, process.stderr];
async function runInTerminal(terminals = STREAMS, ...options: string[]) {
	const before = terminals.map((stream) => stream.isTTY);
	for (const stream of terminals) stream.isTTY = true;
	try {
		await run(...options);
	} finally {
		terminals.forEach((stream, index) => {
			stream.isTTY = before[index] as boolean;
		});
	}
}
const notes = () => stderr.mock.calls.join("");
const failure = (status: number, code: string, mayHaveApplied: boolean, planDigest?: string) =>
	new CoordinatorAccessEditError(status, code, { mayHaveApplied, planDigest });
const adoptedAs = (digest: string) => failure(409, "group_already_adopted", false, digest);
const withoutDigest = ({ digest: _digest, ...rest }: Record<string, unknown>) => rest;

it("shows the preview, asks, and adopts what the preview showed", async () => {
	await runInTerminal();

	expect(String(vi.mocked(console.log).mock.calls)).toContain('Space "Work"');
	expect(
		mocks.confirm.mock.calls.map(([{ message, initialValue }]) => [message, initialValue]),
	).toEqual([
		[expect.stringContaining("run 0.55 or newer?"), false],
		[expect.stringContaining("Have you added the file"), false],
		[expect.stringContaining("This can't be undone."), false],
	]);
	const [target, request] = mocks.preview.mock.calls[0] ?? [];
	expect(mocks.commit.mock.calls).toEqual([
		[
			target,
			{
				groupId: "group-a",
				digest: ANSWER.digest,
				exports: [{ ...request.exports[0], exportedAt: expect.any(String) }],
			},
		],
	]);
	expect(notes()).toContain("The coordinator now manages");
	expect(process.exitCode).toBeUndefined();
});

it("doesn't ask about admin devices when the coordinator stops those that aren't updated", async () => {
	mocks.refusesOldDevices.mockResolvedValue(true);
	await runInTerminal();
	expect(mocks.confirm.mock.calls.map(([{ message }]) => message)).toEqual([
		expect.stringContaining("Have you added the file"),
		expect.stringContaining("This can't be undone."),
	]);
	expect(notes()).toContain("An admin device that isn't updated may");
	expect(mocks.commit).toHaveBeenCalledTimes(1);
});

it("saves nothing when the coordinator doesn't say so any more right before the write", async () => {
	mocks.refusesOldDevices.mockResolvedValueOnce(true);
	await runInTerminal();
	expect(mocks.refusesOldDevices).toHaveBeenCalledTimes(2);
	expect(mocks.commit).not.toHaveBeenCalled();
	expect(notes()).toContain("The coordinator no longer says");
	expect(process.exitCode).toBe(1);
});

it("sends this device's records as they are after the questions", async () => {
	mocks.confirm.mockImplementation(async () => {
		mocks.listSpaces.mockResolvedValue([
			{ scope_id: "space-a", label: "Work", coordinator_id: URL },
			{ scope_id: "space-b", label: "New", coordinator_id: URL },
		]);
		return true;
	});
	await runInTerminal();
	const [, request] = mocks.commit.mock.calls[0] ?? [];
	expect(request.exports[0].spaces).toHaveLength(2);
	expect(request.digest).toBe(ANSWER.digest);
});

it.each([
	["the first question", [false]],
	["the second question", [true, false]],
	["the third question", [true, true, false]],
	["a cancelled prompt", [Symbol("cancel")]],
])("changes nothing without a yes to %s", async (_what, answers) => {
	for (const answer of answers) mocks.confirm.mockResolvedValueOnce(answer);
	await runInTerminal();
	expect(mocks.confirm).toHaveBeenCalledTimes(answers.length);
	expect(mocks.commit).not.toHaveBeenCalled();
	expect(notes()).toContain("Nothing was changed.");
});

it("only previews outside a terminal and with --json", async () => {
	await run();
	await run("--json");
	expect(JSON.parse(String(vi.mocked(console.log).mock.lastCall?.[0]))).toEqual({
		...ANSWER.answer,
		adopted: false,
	});
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(mocks.commit).not.toHaveBeenCalled();
	expect(process.exitCode).toBeUndefined();
});

it.each(STREAMS.map((stream, index) => [["stdin", "stdout", "stderr"][index], stream] as const))(
	"only previews while %s isn't a terminal",
	async (_name, other) => {
		await runInTerminal(STREAMS.filter((stream) => stream !== other));
		expect(mocks.confirm).not.toHaveBeenCalled();
		expect(mocks.commit).not.toHaveBeenCalled();
		expect(notes()).toContain("Nothing was changed.");
	},
);

it("saves nothing when the device was set to another coordinator after the preview", async () => {
	mocks.confirm.mockImplementation(async () => {
		mocks.readConfig.mockReturnValue({
			sync_coordinator_url: "https://other.example.test",
			sync_coordinator_admin_secret: "fixture-admin-secret",
		});
		return true;
	});
	await runInTerminal();
	expect(mocks.commit).not.toHaveBeenCalled();
	expect(notes()).toContain("another coordinator since the preview");
	expect(process.exitCode).toBe(1);
});

it("doesn't ask while something stops the adoption", async () => {
	mocks.preview.mockResolvedValue({ ...ANSWER, stops: [{ kind: "something_new" }] });
	await runInTerminal();
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(mocks.commit).not.toHaveBeenCalled();
	expect(process.exitCode).toBe(1);
});

it.each([
	[409, "adoption_plan_changed", "Something changed since the preview. The group isn't adopted."],
	[404, "coordinator_unavailable", "This coordinator can't adopt a group yet."],
])("explains the refusal %s %s", async (status, code, message) => {
	mocks.commit.mockRejectedValue(failure(status, code, status === 404));
	await runInTerminal();
	expect(notes()).toContain(message);
	expect(mocks.preview).toHaveBeenCalledTimes(1);
	expect(process.exitCode).toBe(1);
});

it.each([
	["is adopted", adoptedAs(ANSWER.digest), undefined, "now manages"],
	["is adopted with another plan", adoptedAs("other"), 1, "didn't confirm"],
	["can't be read", failure(0, "coordinator_unavailable", false), 1, "didn't confirm"],
	["isn't adopted", null, 1, "didn't confirm"],
])(
	"looks again after a lost answer, when the group %s",
	async (_state, again, exitCode, message) => {
		mocks.commit.mockImplementation(async () => {
			// The second look has to ask the coordinator that got the request.
			mocks.readConfig.mockReturnValue({ sync_coordinator_url: "https://other.example.test" });
			throw failure(0, "coordinator_unavailable", true);
		});
		mocks.preview.mockResolvedValueOnce(ANSWER);
		if (again) mocks.preview.mockRejectedValueOnce(again);
		await runInTerminal();
		expect(mocks.preview.mock.lastCall).toEqual(mocks.commit.mock.lastCall?.map(withoutDigest));
		expect(notes()).toContain(message);
		expect(process.exitCode).toBe(exitCode);
	},
);

/** The preview while the coordinator lacks these people's removals. */
const withoutRemovals = (...people: string[]): AdoptionPreviewAnswer => ({
	...ANSWER,
	digest: `without-${people.join("-")}`,
	teams: [
		{
			teamId: "team-a",
			contents: {
				deviceMode: "reviewed_allowlist",
				memberIdentityIds: ["person-kept"],
				deviceChoices: [],
			},
			withoutRoster: null,
			peopleLeftOff: [
				{ identityId: "person-new", reason: "no_ownership_record" },
				...people.map((identityId) => ({ identityId, reason: "removal_not_recorded" })),
			],
			reviewsLeftOff: [],
			deniedForGood: [],
		},
	],
});
const questions = () => mocks.confirm.mock.calls.map(([{ message }]) => message);

it("records removals that only an admin device knows, and adopts what the next preview shows", async () => {
	mocks.preview.mockResolvedValueOnce(withoutRemovals("person-b", "person-c"));
	await runInTerminal();

	const target = { remoteUrl: URL, adminSecret: "fixture-admin-secret" };
	const removal = { groupId: "group-a", teamId: "team-a", removedByDeviceId: DEVICE };
	expect(mocks.record.mock.calls).toEqual([
		[target, { ...removal, identityId: "person-b" }],
		[target, { ...removal, identityId: "person-c" }],
	]);
	expect(notes()).toContain('person-b, from Team "team-a"');
	expect(questions()).toEqual([
		expect.stringContaining("run 0.55 or newer?"),
		expect.stringContaining("Have you added the file"),
		expect.stringContaining("Record these removals"),
		expect.stringContaining("Adopt this group?"),
	]);
	const [recorded, previewed] = [mocks.record, mocks.preview].map(
		(mock) => mock.mock.invocationCallOrder.at(-1) ?? 0,
	);
	expect(previewed).toBeGreaterThan(recorded as number);
	expect(vi.mocked(console.log)).toHaveBeenCalledTimes(2);
	expect(mocks.commit.mock.lastCall?.[1].digest).toBe(ANSWER.digest);
});

it("also records the removals of a Team that gets no roster", async () => {
	const file = join(dir, "other.json");
	const team = {
		teamId: "team-b",
		state: "active",
		// Only the coordinator knows that this Team is in the group.
		group: "none",
		deviceMode: "reviewed_allowlist",
		memberIdentityIds: [],
		removedIdentityIds: ["person-b", "person-c"],
		choices: [],
		permanentRefusals: [],
	};
	const exported = {
		version: 1,
		coordinatorId: URL,
		groupId: "group-a",
		deviceId: "other-admin",
		exportedAt: "2026-01-01T00:00:00.000Z",
		spaces: [],
		teams: [team, { ...team, teamId: "team-c" }],
	};
	writeFileSync(file, JSON.stringify(exported));
	const [listed] = withoutRemovals().teams;
	if (!listed) throw new Error("no Team");
	mocks.preview.mockResolvedValue({
		...ANSWER,
		teams: [
			{
				...listed,
				teamId: "team-b",
				contents: null,
				withoutRoster: "not_active",
				peopleLeftOff: [],
			},
		],
	});
	const onRecord = (identity_id: string) => ({ team_id: "team-b", identity_id });
	mocks.listRemovals.mockImplementation(async () => [
		onRecord("person-c"),
		...(mocks.record.mock.calls.length > 0 ? [onRecord("person-b")] : []),
	]);

	await runInTerminal(STREAMS, "--export", file);

	const recorded = mocks.record.mock.calls.map(([, { teamId, identityId }]) => [
		teamId,
		identityId,
	]);
	expect(recorded).toEqual([["team-b", "person-b"]]);
	expect(mocks.commit).toHaveBeenCalledTimes(1);
});

it("asks again when the next preview has another removal to record", async () => {
	mocks.preview
		.mockResolvedValueOnce(withoutRemovals("person-b"))
		.mockResolvedValueOnce(withoutRemovals("person-c"));
	await runInTerminal();
	expect(mocks.record.mock.calls.map(([, { identityId }]) => identityId)).toEqual([
		"person-b",
		"person-c",
	]);
	expect(mocks.commit).toHaveBeenCalledTimes(1);
});

it("says that the first removals stay when the admin declines the next ones", async () => {
	mocks.preview
		.mockResolvedValueOnce(withoutRemovals("person-b"))
		.mockResolvedValueOnce(withoutRemovals("person-c"));
	for (const answer of [true, true, true, false]) mocks.confirm.mockResolvedValueOnce(answer);
	await runInTerminal();
	expect(mocks.record).toHaveBeenCalledTimes(1);
	expect(mocks.commit).not.toHaveBeenCalled();
	expect(notes()).toContain("The group isn't adopted. The removals that you confirmed stay");
	expect(notes()).not.toContain("Nothing was changed.");
});

it("neither records nor adopts when the admin doesn't want to record the removals", async () => {
	mocks.preview.mockResolvedValue(withoutRemovals("person-b"));
	for (const answer of [true, true, false]) mocks.confirm.mockResolvedValueOnce(answer);
	await runInTerminal();
	expect(mocks.record).not.toHaveBeenCalled();
	expect(mocks.commit).not.toHaveBeenCalled();
	expect(notes()).toContain("Nothing was changed.");
});

it("doesn't adopt when a removal isn't confirmed", async () => {
	mocks.preview.mockResolvedValue(withoutRemovals("person-b", "person-c"));
	mocks.record.mockRejectedValueOnce(new Error("lost"));
	await runInTerminal();
	expect(mocks.record).toHaveBeenCalledTimes(1);
	expect(mocks.commit).not.toHaveBeenCalled();
	expect(notes()).toContain("may have only some of them on record. The group isn't adopted.");
	expect(notes()).not.toContain("Nothing was");
	expect(process.exitCode).toBe(1);
});

const LIMIT =
	"The group isn't adopted. The coordinator limits admin requests each minute, counted across all admin devices. Wait about a minute, then run the command again.";
const limited = () => new RemoteCoordinatorRequestError(429, "rate_limited");

it("says to wait when the coordinator's request limit stops a step before the adoption", async () => {
	mocks.listRemovals.mockRejectedValueOnce(limited());
	await runInTerminal();
	expect(notes()).toContain(`couldn't say which devices belong to removed people. ${LIMIT}`);
	expect(notes()).toContain("Nothing was saved.");

	mocks.preview.mockResolvedValue(withoutRemovals("person-b"));
	mocks.record.mockRejectedValueOnce(limited());
	await runInTerminal();
	expect(notes()).toContain(`may have only some of them on record. ${LIMIT}`);
	expect(mocks.commit).not.toHaveBeenCalled();
});

it("says to run it again when the coordinator couldn't say who was removed", async () => {
	mocks.listRemovals.mockRejectedValueOnce(new Error("lost"));
	await runInTerminal();
	expect(notes()).toContain("The group isn't adopted. Run it again.");
	expect(notes()).not.toContain("Wait about a minute");
});

it("doesn't adopt when something stops the adoption after the removals are recorded", async () => {
	mocks.preview
		.mockResolvedValueOnce(withoutRemovals("person-b"))
		.mockResolvedValue({ ...ANSWER, stops: [{ kind: "something_new" }] });
	await runInTerminal();
	expect(mocks.commit).not.toHaveBeenCalled();
	expect(notes()).toContain("The removals that you confirmed stay on the coordinator.");
	expect(notes()).toContain("Settle what stops the adoption first. The group isn't adopted.");
	expect(notes()).not.toContain("Nothing was");
	expect(process.exitCode).toBe(1);
});

it("says that the group isn't adopted when only the removals were recorded", async () => {
	mocks.preview.mockResolvedValueOnce(withoutRemovals("person-b"));
	for (const answer of [true, true, true, false]) mocks.confirm.mockResolvedValueOnce(answer);
	await runInTerminal();
	expect(mocks.commit).not.toHaveBeenCalled();
	expect(notes()).toContain("The group isn't adopted.");
	expect(notes()).not.toContain("Nothing was changed.");
});

it.each([
	[null, "Nothing was saved."],
	["person-b", "The removals that you confirmed stay on the coordinator."],
])("says what was saved when the plan changed, with removal of %s", async (person, saved) => {
	if (person) mocks.preview.mockResolvedValueOnce(withoutRemovals(person));
	mocks.commit.mockRejectedValue(failure(409, "adoption_plan_changed", false));
	await runInTerminal();
	expect(notes()).toContain("The group isn't adopted.");
	expect(notes()).toContain(saved);
	expect(notes().includes("Nothing was saved.")).toBe(person === null);
});

it("records nothing outside a terminal", async () => {
	mocks.preview.mockResolvedValue(withoutRemovals("person-b"));
	await run();
	expect(mocks.record).not.toHaveBeenCalled();
	expect(String(vi.mocked(console.log).mock.lastCall?.[0])).toContain("asks to record that first");
});

const PHONE = "device-phone";
const enrolled = (device_id: string, display_name: string, identity_id: string | null) => ({
	device_id,
	display_name,
	identity_id,
});
const removal = { team_id: "team-a", identity_id: "ada", removed_at: "2026-01-01T00:00:00.000Z" };
const localDb = (sql: string) => {
	const store = new MemoryStore(join(dir, "mem.sqlite"));
	store.db.exec(sql);
	store.close();
};

/** The coordinator still lists the phone of Ada, who was removed from a Team. */
function keepPhoneOfAda() {
	const [space] = ANSWER.spaces;
	const [entry] = space?.entries ?? [];
	if (!space || entry?.kind !== "device") throw new Error("no entry");
	const entries = [entry, { ...entry, deviceId: PHONE, ownershipBindingId: null }];
	mocks.preview.mockResolvedValue({ ...ANSWER, spaces: [{ ...space, entries }] });
	mocks.listDevices.mockResolvedValue([
		enrolled(DEVICE, "Desktop", "me"),
		enrolled(PHONE, "Phone", "ada"),
	]);
	mocks.listRemovals.mockResolvedValue([removal]);
	localDb(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
		VALUES ('ada', 'Ada', 0, 'active', 'then', 'then')`);
}

describe("devices of people who were removed from a Team", () => {
	beforeEach(keepPhoneOfAda);

	it("names each one with its Space and person, and asks about them on their own", async () => {
		await runInTerminal();

		// A device that is off can be turned on after the adoption.
		expect(mocks.listDevices.mock.calls.every(([{ includeDisabled }]) => includeDisabled)).toBe(
			true,
		);

		expect(String(vi.mocked(console.log).mock.lastCall?.[0])).toContain(
			'These devices belong to people who were removed from a Team, and would have access after the adoption:\n  Phone, of Ada: "Work"',
		);
		expect(questions()).toEqual([
			expect.stringContaining("run 0.55 or newer?"),
			expect.stringContaining("Have you added the file"),
			"Give these devices of removed people access?",
			expect.stringContaining("Adopt this group?"),
		]);
		expect(mocks.commit).toHaveBeenCalledTimes(1);
	});

	it("doesn't adopt the group without a yes to that question", async () => {
		for (const answer of [true, true, false]) mocks.confirm.mockResolvedValueOnce(answer);
		await runInTerminal();

		expect(mocks.commit).not.toHaveBeenCalled();
		expect(notes()).toContain("Nothing was changed.");
		expect(notes()).toContain("codemem coordinator domain revoke");
	});

	it("finds a device whose owner only this device knows", async () => {
		mocks.listDevices.mockResolvedValue([enrolled(PHONE, "Phone", null)]);
		localDb(`INSERT INTO identity_devices(device_id, identity_id, display_name, status, provenance,
			 revision, migration_state, idempotency_key, created_at, updated_at)
			 VALUES ('${PHONE}', 'ada', 'Phone', 'active', 'test', 'r', 'user_managed', 'k', 'then', 'then')`);
		await runInTerminal();
		expect(questions()).toContain("Give these devices of removed people access?");
	});

	it("doesn't ask when they have no access", async () => {
		mocks.preview.mockResolvedValue(ANSWER);
		await runInTerminal();
		expect(questions()).not.toContain("Give these devices of removed people access?");
		expect(mocks.commit).toHaveBeenCalledTimes(1);
	});

	it("stops when another one appears after the questions", async () => {
		mocks.confirm.mockImplementation(async () => {
			mocks.listDevices.mockResolvedValue([
				enrolled(DEVICE, "Desktop", "ada"),
				enrolled(PHONE, "Phone", "ada"),
			]);
			return true;
		});
		await runInTerminal();
		expect(mocks.commit).not.toHaveBeenCalled();
		expect(notes()).toContain("Something changed since the preview.");
		expect(process.exitCode).toBe(1);
	});

	it.each([
		["the removals", mocks.listRemovals],
		["the devices", mocks.listDevices],
	])("neither asks nor adopts when it can't read %s", async (_name, read) => {
		read.mockRejectedValue(new Error("unreachable"));
		await runInTerminal();
		expect(mocks.confirm).not.toHaveBeenCalled();
		expect(mocks.commit).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(1);
	});

	it("only names them outside a terminal", async () => {
		await run();
		expect(String(vi.mocked(console.log).mock.lastCall?.[0])).toContain("Phone, of Ada");
		expect(mocks.confirm).not.toHaveBeenCalled();
		expect(mocks.commit).not.toHaveBeenCalled();
	});
});

describe("somebody removed while the adoption is saved", () => {
	beforeEach(keepPhoneOfAda);

	it("names access that nobody was asked about, when somebody was removed meanwhile", async () => {
		await runInTerminal();
		expect(notes()).toContain("The coordinator now manages access.");
		expect(notes()).not.toContain("while the group was adopted");
		expect(process.exitCode).toBeUndefined();

		mocks.commit.mockImplementation(async () => {
			mocks.listRemovals.mockResolvedValue([removal, { ...removal, identity_id: "me" }]);
			return { commitId: "commit" };
		});
		await runInTerminal(STREAMS, "--keys-dir", dir);
		expect(notes()).toContain("You weren't asked about these devices");
		expect(notes()).toContain('Desktop, of me: "Work"');
		expect(notes()).toContain(
			`codemem coordinator domain access group-a space-a --remove-device ${DEVICE}`,
		);
		expect(notes()).toContain("Run it with the same --db-path and --keys-dir options as this one.");
		// The admin has said yes to this one.
		expect(notes()).not.toContain(`--remove-device ${PHONE}`);
		expect(process.exitCode).toBe(1);
	});

	it("doesn't report a finished adoption when it can't check again", async () => {
		const success = vi.spyOn(p.log, "success");
		mocks.commit.mockImplementation(async () => {
			mocks.listRemovals.mockRejectedValue(new Error("unreachable"));
			return { commitId: "commit" };
		});
		await runInTerminal();
		expect(success).not.toHaveBeenCalled();
		expect(notes()).toContain("The coordinator now manages access.");
		expect(notes()).toContain("Couldn't check whether somebody was removed from a Team");
		expect(notes()).toContain("`codemem sync doctor` with the same --db-path and --config options");
		expect(process.exitCode).toBe(1);

		// The command checks only the groups that this device has seen as adopted.
		const store = new MemoryStore(join(dir, "mem.sqlite"));
		const group = { coordinatorUrl: URL, groupId: "group-a" };
		expect(isAdoptedCoordinatorGroup(store.db, group)).toBe(true);
		store.close();
	});

	it.each([
		[
			limited(),
			"The coordinator limits admin requests each minute, counted across all admin devices. Wait about a minute, then run `codemem sync doctor`",
		],
		[
			new RemoteCoordinatorRequestError(403, "forbidden"),
			"The coordinator refused the admin secret. Check it, then run `codemem sync doctor`",
		],
		[
			new RemoteCoordinatorRequestError(500, "server_error"),
			"The coordinator answered with an error (500). Run `codemem sync doctor`",
		],
		[
			Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }),
			"Another codemem process keeps the database busy. Run `codemem sync doctor`",
		],
	])("says why it can't check again: %s", async (error, reason) => {
		mocks.commit.mockImplementation(async () => {
			mocks.listRemovals.mockRejectedValue(error);
			return { commitId: "commit" };
		});
		await runInTerminal();
		expect(notes()).toContain("The coordinator now manages access.");
		expect(notes()).toContain(`while the group was adopted. ${reason}`);
		expect(process.exitCode).toBe(1);
	});

	it("offers no command with an ID that a shell could run", async () => {
		mocks.listRemovals.mockResolvedValue([]);
		mocks.listDevices.mockResolvedValue([enrolled("$(id)", "Phone", "ada")]);
		const [space] = ANSWER.spaces;
		const [entry] = space?.entries ?? [];
		mocks.preview.mockResolvedValue({
			...ANSWER,
			spaces: [{ ...space, entries: [{ ...entry, deviceId: "$(id)" }] }],
		});
		mocks.commit.mockImplementation(async () => {
			mocks.listRemovals.mockResolvedValue([removal]);
			return { commitId: "commit" };
		});
		await runInTerminal();
		expect(notes()).toContain("--remove-device <device ID>");
		expect(notes()).not.toContain("$(id)");
	});
});
