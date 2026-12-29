import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AdoptionPreviewAnswer, CoordinatorAccessEditError, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, type MockInstance, vi } from "vitest";
import { buildCoordinatorCommand } from "./coordinator.js";

const mocks = vi.hoisted(() => ({
	readConfig: vi.fn(),
	listSpaces: vi.fn(),
	listDevices: vi.fn(),
	preview: vi.fn(),
	refusesOldDevices: vi.fn(),
	commit: vi.fn(),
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
async function runInTerminal(terminals = STREAMS) {
	const before = terminals.map((stream) => stream.isTTY);
	for (const stream of terminals) stream.isTTY = true;
	try {
		await run();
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

it("shows the preview, asks twice, and adopts what the preview showed", async () => {
	await runInTerminal();

	expect(String(vi.mocked(console.log).mock.calls)).toContain('Space "Work"');
	expect(
		mocks.confirm.mock.calls.map(([{ message, initialValue }]) => [message, initialValue]),
	).toEqual([
		[expect.stringContaining("run 0.55 or newer?"), false],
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
	[409, "adoption_plan_changed", "Something changed since the preview. Nothing was saved."],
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
