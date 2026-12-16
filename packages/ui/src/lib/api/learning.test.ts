import { expect, it, vi } from "vitest";
import { requestLearning } from "./account";
import {
	confirmPassage,
	decideLesson,
	learningDetail,
	learningPage,
	previewPassage,
} from "./learning";

vi.mock("./account", async (original) => ({
	...(await original<typeof import("./account")>()),
	requestLearning: vi.fn(),
}));

const signal = new AbortController().signal;
const repositoryIdentity = "/fixture/long/repository/.git";
const displayRevision = "a".repeat(64);

const draft = {
	memoryId: 7,
	conditions: { taskKey: "build", tool: "wrapper", toolVersion: "2" },
	change: { action: "suppress", position: "trailing", remove: "Old\nsteps." },
} as const;
const passage = {
	repositoryIdentity,
	memoryId: draft.memoryId,
	conditions: draft.conditions,
	action: draft.change.action,
	position: draft.change.position,
	title: "Build",
	remove: "Old\r\nsteps.",
	retain: "Keep this.",
	memoryRev: 3,
	token: displayRevision,
};

it.each([
	{ repositoryIdentity: "another" },
	{ memoryId: 8 },
	{ action: "undo" },
	{ position: undefined },
	{ conditions: { ...draft.conditions, toolVersion: "1" } },
	{ conditions: { ...draft.conditions, branch: "release" } },
	{ remove: "Different steps." },
	{ retain: " " },
	{ token: "" },
])("rejects a mismatched or incomplete passage preview %#", async (override) => {
	vi.mocked(requestLearning).mockResolvedValueOnce({ ...passage, ...override });
	await expect(previewPassage(repositoryIdentity, draft, signal)).rejects.toMatchObject({
		code: "invalid_response",
	});
});

it.each([
	{ branch: undefined, environment: "ci" },
	{ branch: "release", environment: undefined },
])(
	"accepts optional conditions omitted by JSON without dropping defined scope %#",
	async (optional) => {
		const conditions = { ...draft.conditions, ...optional };
		const echoed = JSON.parse(JSON.stringify(conditions));
		vi.mocked(requestLearning)
			.mockResolvedValueOnce({ ...passage, conditions: echoed })
			.mockResolvedValueOnce(passage);
		const request = { ...draft, conditions };
		await expect(previewPassage(repositoryIdentity, request, signal)).resolves.toMatchObject({
			conditions: echoed,
		});
		await expect(previewPassage(repositoryIdentity, request, signal)).rejects.toMatchObject({
			code: "invalid_response",
		});
	},
);

it("displays stored line endings but confirms only the draft, revision and token", async () => {
	vi.mocked(requestLearning).mockResolvedValueOnce(passage).mockResolvedValueOnce({
		memoryId: 7,
		memoryRev: 3,
		action: "suppress",
	});
	const preview = await previewPassage(repositoryIdentity, draft, signal);
	expect(preview.remove).toBe(passage.remove);
	await confirmPassage(repositoryIdentity, preview, signal);
	expect(requestLearning).toHaveBeenLastCalledWith(
		{
			repositoryIdentity,
			operation: { ...draft, kind: "confirmPassage", memoryRev: 3, previewToken: passage.token },
		},
		signal,
	);
});

it("rejects confirmation of a different revision during undo", async () => {
	const undo = { ...draft, change: { action: "undo", position: "trailing" } } as const;
	vi.mocked(requestLearning)
		.mockResolvedValueOnce({ ...passage, action: "undo" })
		.mockResolvedValueOnce({ action: "undo", memoryId: 7, memoryRev: 4 });
	const preview = await previewPassage(repositoryIdentity, undo, signal);
	await expect(confirmPassage(repositoryIdentity, preview, signal)).rejects.toMatchObject({
		code: "invalid_response",
	});
});

it("rejects a list with an invalid continuation", async () => {
	vi.mocked(requestLearning).mockResolvedValueOnce({ items: [], next: "../elsewhere" });
	await expect(
		learningPage({ repositoryIdentity, operation: { kind: "list" } }, signal),
	).rejects.toMatchObject({ code: "invalid_response" });
});

it("rejects incomplete evidence before using its approval token", async () => {
	vi.mocked(requestLearning).mockResolvedValueOnce({
		displayRevision,
		approvalToken: "b".repeat(64),
		claims: [],
	});
	await expect(
		learningDetail(repositoryIdentity, { kind: "detail", displayRevision }, signal),
	).rejects.toMatchObject({ code: "invalid_response" });
});

it("rejects a successful HTTP response that does not confirm the next decision version", async () => {
	vi.mocked(requestLearning).mockResolvedValueOnce({
		displayRevision,
		channel: "review",
		status: "dismissed",
		version: 0,
		correction: null,
		scope: null,
		snoozeUntilMs: null,
		approvalNeedsRefresh: false,
	});
	await expect(
		decideLesson(
			repositoryIdentity,
			{
				kind: "decide",
				displayRevision,
				expectedVersion: 0,
				requestToken: "b".repeat(64),
				decision: { action: "dismiss" },
			},
			signal,
		),
	).rejects.toMatchObject({ code: "invalid_response" });
});
