import { expect, it, vi } from "vitest";
import { createReview, panelName } from "../tui/review.js";

function fixture() {
	const panel = { name: panelName, sessionID: "session" };
	const messages = ["first", "last"].map((id) => ({ id, type: "user", text: "same" }));
	messages.push({ id: "assistant", type: "assistant", text: "same" });
	const item = {
		attemptId: "a",
		target: "claim",
		version: 0,
		excerpt: "fact",
		replacement: true,
		rating: null,
	};
	const client = {
		trainingPreferences: vi.fn(async () => ({ enabled: true, binding: "on" })),
		setTraining: vi.fn(async () => ({ enabled: false, binding: "off" })),
		listTurn: vi.fn(async () => ({
			targets: [
				item,
				{ ...item, attemptId: "b", target: "missing", excerpt: null, replacement: false },
			],
		})),
		rateTurn: vi.fn(async (input) => {
			item.version++;
			item.rating = input.action === "undo" ? null : input.action;
			return { saved: true };
		}),
	};
	const ctx = {
		location: { directory: "/checkout", workspaceID: "workspace" },
		client: { rpc: () => client },
		ui: {
			panel: { current: () => panel, close: vi.fn() },
			dialog: { prompt: vi.fn(async () => "private") },
		},
		data: { session: { message: { list: () => messages, sync: vi.fn() } } },
	};
	const publish = vi.fn();
	const review = createReview(ctx, panel.sessionID, publish);
	return { review, ctx, panel, client, messages, state: () => publish.mock.calls.at(-1)[0] };
}

it("does not infer empty retrieval from unavailable review data", async () => {
	const { review, client, state } = fixture();
	client.listTurn.mockResolvedValueOnce({ targets: [] });
	await review.start();
	expect(state().status).toContain("or training was turned off after it");
});

it("uses exact user IDs, distinguishes retries, and undoes the latest version", async () => {
	const { review, client, ctx } = fixture();
	await review.start();
	expect(client.listTurn).toHaveBeenCalledWith(
		{ sessionId: "session", messageId: "last" },
		expect.objectContaining({ location: ctx.location }),
	);
	await review.press("left");
	await review.press("c");
	await Promise.all([review.press("r"), review.press("r")]);
	expect(client.rateTurn).toHaveBeenCalledTimes(1);
	expect(client.rateTurn.mock.calls[0][0]).toEqual({
		sessionId: "session",
		messageId: "first",
		target: "claim",
		version: 0,
		action: "incorrect_replacement",
		correction: "private",
	});
	await review.press("z");
	expect(client.rateTurn.mock.calls[1][0]).toEqual({
		sessionId: "session",
		messageId: "first",
		target: "claim",
		version: 1,
		action: "undo",
	});
	await review.press("s");
	await review.press("h");
	expect(client.rateTurn).toHaveBeenCalledTimes(2);
	await review.press("m");
	expect(client.rateTurn.mock.calls[2][0]).toMatchObject({ target: "missing", action: "missing" });
});

it("requests suggestions only in sampling modes and never rates them automatically", async () => {
	const { review, client, state } = fixture();
	await review.start();
	client.setTraining.mockResolvedValueOnce({ enabled: true, mode: "active", binding: "new" });
	client.listTurn.mockResolvedValueOnce({
		targets: [{ target: "first" }, { target: "second" }],
		suggested: "second",
	});
	await review.press("v");
	expect(client.setTraining.mock.calls[0][0]).toEqual({
		sessionId: "session",
		binding: "on",
		enabled: true,
		mode: "active",
	});
	expect(client.listTurn.mock.calls.at(-1)[0]).toMatchObject({
		sampleBinding: "new",
		messageId: "last",
	});
	expect(state()).toMatchObject({ itemIndex: 1, status: "Suggested for review" });
	expect(client.rateTurn).not.toHaveBeenCalled();
});

it("does not read turns when disabled or reuse a stale binding", async () => {
	const { review, client } = fixture();
	client.trainingPreferences.mockResolvedValueOnce({ enabled: false, binding: "off" });
	await review.start();
	expect(client.listTurn).not.toHaveBeenCalled();
	client.setTraining.mockResolvedValueOnce({ unavailable: true });
	await review.press("t");
	await review.press("t");
	expect(client.setTraining).toHaveBeenCalledTimes(1);
	expect(client.setTraining.mock.calls[0][0]).toEqual({
		sessionId: "session",
		enabled: true,
		binding: "off",
	});
});

it.each(["session", "workspace", "dispose"])("drops responses after %s changes", async (mode) => {
	const { review, ctx, panel, client, state } = fixture();
	client.listTurn.mockImplementationOnce(async () => {
		if (mode === "session") panel.sessionID = "other";
		if (mode === "workspace") ctx.location.workspaceID = "other";
		if (mode === "dispose") review.dispose();
		return { targets: [{ excerpt: "private" }] };
	});
	await review.start();
	await review.press("w");
	expect(state().targets).toBeUndefined();
	expect(client.rateTurn).not.toHaveBeenCalled();
});

it("never retries a stale rating or grades a removed message", async () => {
	const { review, client, messages } = fixture();
	await review.start();
	await review.press("left");
	client.rateTurn.mockResolvedValueOnce({ unavailable: true });
	await review.press("h");
	await review.press("h");
	await review.press("f");
	expect(client.listTurn.mock.calls.at(-1)[0].messageId).toBe("first");
	messages.splice(0, 1);
	await review.press("w");
	expect(client.rateTurn).toHaveBeenCalledTimes(1);
});
