import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AdoptionPreviewAnswer,
	CoordinatorAccessEditError,
	MemoryStore,
	type RefusalExport,
	RemoteCoordinatorRequestError,
} from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildCoordinatorCommand } from "./coordinator.js";

const mocks = vi.hoisted(() => ({
	readConfig: vi.fn(),
	listSpaces: vi.fn(),
	listDevices: vi.fn(),
	listRemovals: vi.fn(),
	preview: vi.fn(),
	refusesOldDevices: vi.fn(),
	readBindings: vi.fn(),
	hasInvitations: vi.fn(),
}));
vi.mock("@codemem/core", async (original) => ({
	...(await original<typeof import("@codemem/core")>()),
	readCodememConfigFile: mocks.readConfig,
	coordinatorListScopesAction: mocks.listSpaces,
	coordinatorListDevicesAction: mocks.listDevices,
	coordinatorListTeamMemberRemovalsAction: mocks.listRemovals,
	coordinatorPreviewGroupAdoptionAction: mocks.preview,
	readCoordinatorRefusesJobEndings: mocks.refusesOldDevices,
	coordinatorReadTeamGroupBindingsAction: mocks.readBindings,
	coordinatorHasTeamInvitationsAction: mocks.hasInvitations,
}));

const URL = "https://coordinator.example.test";
const DEVICE = "device-admin";
const initialExitCode = process.exitCode;
let dir: string;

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

const exported = (changes: Partial<RefusalExport> = {}): RefusalExport => ({
	version: 1,
	coordinatorId: URL,
	groupId: "group-a",
	deviceId: "device-b",
	exportedAt: "2026-10-01T00:00:00.000Z",
	spaces: [{ scopeId: "space-a", refusals: [] }],
	teams: [],
	...changes,
});

function save(name: string, value: unknown): string {
	const file = join(dir, name);
	writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
	return file;
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-preview-adoption-"));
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
	mocks.listRemovals.mockReset().mockResolvedValue([]);
	mocks.preview.mockReset().mockResolvedValue(ANSWER);
	mocks.refusesOldDevices.mockReset().mockResolvedValue(false);
	mocks.readBindings.mockReset().mockResolvedValue([{ team_id: "team-a", state: "unbound" }]);
	mocks.hasInvitations.mockReset().mockResolvedValue(false);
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
		["group", "preview-adoption", "group-a", "--db-path", join(dir, "mem.sqlite"), ...options],
		{ from: "user" },
	);
const printed = () => String(vi.mocked(console.log).mock.lastCall?.[0]);

it("sends this device's records with the files of the others, signed by this device", async () => {
	const file = save("b.json", exported());

	await run("--export", file, "--keys-dir", join(dir, "keys"), "--json");

	expect(JSON.parse(printed())).toEqual(ANSWER.answer);
	expect(process.exitCode).toBeUndefined();
	expect(mocks.preview.mock.calls).toEqual([
		[
			{
				remoteUrl: URL,
				adminSecret: "fixture-admin-secret",
				device: {
					deviceId: DEVICE,
					dbPath: join(dir, "mem.sqlite"),
					keysDir: join(dir, "keys"),
				},
			},
			{
				groupId: "group-a",
				exports: [expect.objectContaining({ deviceId: DEVICE, groupId: "group-a" }), exported()],
			},
		],
	]);
});

it("shows names, whose records were checked, and that nothing was changed", async () => {
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);

	await run("--export", save("b.json", exported()));

	expect(printed()).toContain('Space "Work"\n  Keeps access: Desktop');
	const notes = stderr.mock.calls.join("");
	expect(notes).toContain("Checked the records of this device and the files of device-b (");
	expect(notes).toContain("Nothing was changed.");
});

it.each([
	["stops them", true, "An admin device that isn't updated may"],
	[
		"doesn't say that it stops them",
		false,
		"update every device with the coordinator's admin secret",
	],
])(
	"says what admin devices that aren't updated mean when the coordinator %s",
	async (_what, refuses, text) => {
		const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		mocks.refusesOldDevices.mockResolvedValue(refuses);
		await run();
		expect(stderr.mock.calls.join("").replace(/\s*│\s*|\s+/gu, " ")).toContain(text);
		expect(mocks.refusesOldDevices).toHaveBeenCalledWith({
			coordinatorUrl: URL,
			adminSecret: "fixture-admin-secret",
			groupId: "group-a",
		});
	},
);

it("shows the preview of a group whose Spaces are all archived", async () => {
	mocks.listSpaces.mockResolvedValue([]);
	mocks.preview.mockResolvedValue({ ...ANSWER, spaces: [], archivedSpaces: 2 });
	await run();
	expect(printed()).toContain("Nothing stops the adoption.");
	expect(process.exitCode).toBeUndefined();
});

it("shows IDs when the coordinator can't list the devices' names", async () => {
	mocks.listDevices.mockRejectedValue(new Error("coordinator_response_too_large"));
	await run();
	expect(printed()).toContain(`Keeps access: ${DEVICE}`);
	expect(printed()).toContain("Couldn't check whether devices of removed people");
	expect(process.exitCode).toBeUndefined();
});

it("says to wait when the coordinator's request limit stops that check", async () => {
	mocks.listRemovals.mockRejectedValue(new RemoteCoordinatorRequestError(429, "rate_limited"));
	await run();
	expect(printed()).toContain(
		"Couldn't check whether devices of removed people would have access. The coordinator limits admin requests each minute, counted across all admin devices. Wait about a minute, then run the command again.",
	);
	expect(process.exitCode).toBeUndefined();
});

it("names a device of a person whom only another admin device has as removed", async () => {
	mocks.listDevices.mockResolvedValue([
		{ device_id: DEVICE, display_name: "Desktop", identity_id: "ada" },
	]);
	const team = {
		teamId: "team-a",
		state: "active" as const,
		group: "this_group" as const,
		deviceMode: "reviewed_allowlist",
		memberIdentityIds: [],
		removedIdentityIds: ["ada"],
		choices: [],
		permanentRefusals: [],
	};
	await run();
	expect(printed()).not.toContain("removed from a Team");
	await run("--export", save("b.json", exported({ teams: [team] })));
	expect(printed()).toContain('would have access after the adoption:\n  Desktop, of ada: "Work"');
});

const stopForUnboundTeam = () =>
	mocks.preview.mockResolvedValue({
		...ANSWER,
		stops: [{ kind: "team_not_bound", teamId: "team-a" }],
	});
const CONNECT = "Run: codemem coordinator team connect team-a group-a";

it.each<[what: string, state: string, invited: boolean, shown: string]>([
	["several groups invited people", "conflict", false, "more than one group has invited people"],
	["this group invited people", "unbound", true, "this group has already invited people"],
	["nobody invited people", "unbound", false, CONNECT],
])("advises on an unconnected Team when %s", async (_what, state, invited, shown) => {
	stopForUnboundTeam();
	mocks.readBindings.mockResolvedValue([{ team_id: "team-a", state }]);
	mocks.hasInvitations.mockResolvedValue(invited);

	await run();

	expect(printed()).toContain(shown);
	expect(mocks.readBindings).toHaveBeenCalledWith({
		remoteUrl: URL,
		adminSecret: "fixture-admin-secret",
		teamIds: ["team-a"],
	});
});

it("says that a Team without a roster is connected to another group", async () => {
	const team = {
		teamId: "team-a",
		contents: null,
		withoutRoster: "not_bound",
		peopleLeftOff: [],
		reviewsLeftOff: [],
		deniedForGood: [],
	};
	mocks.preview.mockResolvedValue({ ...ANSWER, teams: [team] });
	mocks.readBindings.mockResolvedValue([
		{ team_id: "team-a", state: "bound", group_id: "group-b" },
	]);

	await run();

	expect(printed()).toContain("because it is connected to the group group-b.");
	expect(printed()).not.toContain("To connect it first");
	expect(mocks.hasInvitations).not.toHaveBeenCalled();
});

it.each([
	["the Team's group", () => mocks.readBindings.mockRejectedValue(new Error("lost"))],
	["the group's invitations", () => mocks.hasInvitations.mockRejectedValue(new Error("lost"))],
])("names the connect command when %s can't be read", async (_what, fail) => {
	stopForUnboundTeam();
	fail();

	await run();

	expect(printed()).toContain(CONNECT);
	expect(process.exitCode).toBeUndefined();
});

it("reads nothing about Teams for --json", async () => {
	stopForUnboundTeam();

	await run("--json");

	expect(JSON.parse(printed())).toEqual(ANSWER.answer);
	expect(mocks.readBindings).not.toHaveBeenCalled();
});

it("shows a device's name without control characters", async () => {
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	mocks.listDevices.mockResolvedValue([
		{ device_id: "device-b", display_name: "Lap\u001b[2Jtop\u202e" },
	]);

	await run("--export", save("b.json", exported()));

	expect(stderr.mock.calls.join("")).toContain("the files of Lap [2Jtop (");
});

it.each<[what: string, error: string, files: () => string[]]>([
	["that doesn't exist", "file_not_read", () => [join(dir, "missing.json")]],
	["that isn't JSON", "file_not_read", () => [save("b.json", "{")]],
	["of another version", "file_invalid", () => [save("b.json", { ...exported(), version: 2 })]],
	[
		"from another group",
		"file_of_other_group",
		() => [save("b.json", exported({ groupId: "group-b" }))],
	],
	[
		"from this device",
		"file_of_this_device",
		() => [save("b.json", exported({ deviceId: DEVICE }))],
	],
	[
		"from the same device as another one",
		"file_repeated",
		() => [save("b.json", exported()), save("c.json", exported())],
	],
])("sends nothing with a file %s", async (_what, error, files) => {
	await run(...files().flatMap((file) => ["--export", file]), "--json");

	expect(JSON.parse(printed())).toMatchObject({ error });
	expect(process.exitCode).toBe(2);
	expect(mocks.preview).not.toHaveBeenCalled();
});

it.each<[status: number, sent: string, error: string, message: string, detail?: object]>([
	[404, "coordinator_unavailable", "coordinator_outdated", "Update it."],
	[0, "coordinator_unavailable", "coordinator_unavailable", "couldn't be reached"],
	[409, "group_already_adopted", "group_already_adopted", "already manages access"],
	[409, "space_unusable", "space_unusable", "the Space space-a", { scopeId: "space-a" }],
	[401, "unknown_device", "unknown_device", "isn't enrolled in the group"],
	[429, "rate_limited", "rate_limited", "Wait about a minute, then run the command again."],
])("explains the answer %s %s", async (status, sent, error, message, detail = {}) => {
	mocks.preview.mockRejectedValue(
		new CoordinatorAccessEditError(status, sent, { ...detail, mayHaveApplied: false }),
	);

	await run("--json");

	expect(JSON.parse(printed())).toEqual({ error, message: expect.stringContaining(message) });
	expect(process.exitCode).toBe(1);
});

it("explains a failure that isn't the coordinator's, without its details", async () => {
	mocks.preview.mockRejectedValue(new Error("secret detail"));
	await run("--json");
	expect(printed()).not.toContain("secret detail");
	expect(process.exitCode).toBe(1);
});
