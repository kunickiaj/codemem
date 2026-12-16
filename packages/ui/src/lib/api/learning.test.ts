import { expect, it, vi } from "vitest";
import { requestLearning } from "./account";
import { decideLesson, learningDetail, learningPage } from "./learning";

vi.mock("./account", async (original) => ({
	...(await original<typeof import("./account")>()),
	requestLearning: vi.fn(),
}));

const signal = new AbortController().signal;
const repositoryIdentity = "/fixture/long/repository/.git";
const displayRevision = "a".repeat(64);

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
