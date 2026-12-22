import { expect, it, vi } from "vitest";
import { watchOffers } from "../tui/offer.js";

function fixture(mode = "intensive") {
	const location = { directory: "/checkout", workspaceID: "work" };
	const route = { type: "session", sessionID: "here" };
	const message = { id: "turn", time: { created: 10 }, type: "user" };
	const target = { target: "selected", excerpt: "private", version: 0, rating: null };
	const client = {
		trainingPreferences: vi.fn(async () => ({ enabled: mode !== "off", mode, binding: "bound" })),
		listTurn: vi.fn(async () => ({
			targets: [{ ...target, target: "other" }, target],
			suggested: target.target,
		})),
		rateTurn: vi.fn(async () => ({ saved: true })),
	};
	const events = new Map();
	const prompt = vi.fn(async () => " fix ");
	const toast = vi.fn();
	const ctx = {
		location,
		client: {
			rpc: () => ({
				...client,
				events: {
					on: (name, fn) => {
						events.set(name, fn);
						return () => events.delete(name);
					},
				},
			}),
		},
		ui: {
			toast: { show: toast },
			router: { current: () => route },
			panel: { current: () => undefined },
			dialog: { prompt },
		},
		data: {
			on: (name, fn) => {
				events.set(name, fn);
				return () => events.delete(name);
			},
			session: {
				get: () => ({ location }),
				message: { list: () => [message, { type: "assistant" }] },
			},
		},
	};
	const publish = vi.fn();
	const offers = watchOffers(ctx, 5);
	offers.attach("here", publish);
	const event = { data: { sessionID: "here" }, location: { ...location } };
	return {
		location,
		route,
		message,
		client,
		prompt,
		toast,
		event,
		dispose: offers.dispose,
		events,
		finish: () => events.get("session.execution.succeeded")(event),
		card: () => publish.mock.calls.at(-1)?.[0],
	};
}

it.each(["off", "on_demand"])("keeps %s silent", async (mode) => {
	const f = fixture(mode);
	await f.finish();
	expect(f.client.listTurn).not.toHaveBeenCalled();
	expect(f.card()).toBeUndefined();
});

it.each([{ targets: [] }, { unavailable: true }, { targets: [{ target: "x" }] }])(
	"does not invent a suggestion for %o",
	async (result) => {
		const f = fixture("active");
		f.client.listTurn.mockResolvedValueOnce(result);
		await f.finish();
		expect(f.client.listTurn).toHaveBeenCalledWith(
			{ sessionId: "here", messageId: "turn", sampleBinding: "bound" },
			expect.objectContaining({ location: f.location }),
		);
		expect(f.card()).toBeUndefined();
	},
);

it.each(["useful", "irrelevant", "wrong", "skip"])(
	"handles %s once without replay",
	async (action) => {
		const f = fixture();
		expect(f.client.trainingPreferences).not.toHaveBeenCalled();
		await Promise.all([f.finish(), f.finish()]);
		const card = f.card();
		expect(card.excerpt).toBe("private");
		expect(f.prompt).not.toHaveBeenCalled();
		await Promise.all([card.choose(action), card.choose(action)]);
		await f.finish();
		expect(f.client.listTurn).toHaveBeenCalledOnce();
		expect(f.card()).toBeUndefined();
		if (action === "skip") return expect(f.client.rateTurn).not.toHaveBeenCalled();
		expect(f.client.rateTurn).toHaveBeenCalledOnce();
		expect(f.client.rateTurn.mock.calls[0][0]).toEqual({
			action,
			sessionId: "here",
			messageId: "turn",
			target: "selected",
			version: 0,
			...(action === "wrong" ? { correction: "fix" } : {}),
		});
	},
);

it("ignores history, background sessions and other workspaces", async () => {
	const f = fixture();
	f.message.time.created = 1;
	await f.finish();
	f.message.time.created = 10;
	f.route.sessionID = "away";
	await f.finish();
	f.route.sessionID = "here";
	f.event.location.workspaceID = "other";
	await f.finish();
	expect(f.client.trainingPreferences).not.toHaveBeenCalled();
});

it("invalidates an offer on the next execution and removes subscriptions on disposal", async () => {
	const f = fixture();
	await f.finish();
	const card = f.card();
	f.events.get("session.execution.started")(f.event);
	await card.choose("useful");
	expect(f.client.rateTurn).not.toHaveBeenCalled();
	f.message.id = "next";
	await f.finish();
	expect(f.client.listTurn).toHaveBeenCalledTimes(2);
	expect(f.card().excerpt).toBe("private");
	f.dispose();
	expect(f.events.size).toBe(0);
	expect(f.card()).toBeUndefined();
});

it("drops a delayed suggestion after switching workspaces", async () => {
	const f = fixture();
	const pending = Promise.withResolvers();
	f.client.listTurn.mockReturnValueOnce(pending.promise);
	const done = f.finish();
	await vi.waitFor(() => expect(f.client.listTurn).toHaveBeenCalledOnce());
	f.location.workspaceID = "changed";
	pending.resolve({ targets: [{ target: "t", excerpt: "secret" }], suggested: "t" });
	await done;
	expect(f.card()).toBeUndefined();
});

it("keeps a cancelled correction unrated and rejects stale submission", async () => {
	const f = fixture("active");
	await f.finish();
	f.prompt.mockResolvedValueOnce(undefined);
	await f.card().choose("wrong");
	f.prompt.mockImplementationOnce(async () => {
		f.route.sessionID = "away";
		return "private";
	});
	await f.card().choose("wrong");
	expect(f.client.rateTurn).not.toHaveBeenCalled();
	expect(f.toast).toHaveBeenCalledExactlyOnceWith({
		title: "Codemem",
		message: "Correction not saved. Open /codemem-review to try again.",
		variant: "warning",
	});
});

it.each(["failed", "interrupted", "succeeded"])(
	"rechecks an unanswered offer after a %s background wake without sampling twice",
	async (outcome) => {
		const f = fixture();
		await f.finish();
		const old = f.card();
		f.events.get("session.execution.started")(f.event);
		f.client.listTurn.mockResolvedValueOnce({
			targets: [{ target: "selected", excerpt: "rechecked", rating: null, version: 0 }],
		});
		await f.events.get(`session.execution.${outcome}`)?.(f.event);
		expect(f.card()?.excerpt).toBe("rechecked");
		expect(f.client.listTurn.mock.calls[1][0]).toEqual({ sessionId: "here", messageId: "turn" });
		await old.choose("useful");
		expect(f.client.rateTurn).not.toHaveBeenCalled();
	},
);

it.each(["failed", "interrupted"])(
	"never samples a new message after %s execution",
	async (outcome) => {
		const f = fixture();
		await f.finish();
		f.events.get("session.execution.started")(f.event);
		f.message.id = "different";
		await f.events.get(`session.execution.${outcome}`)(f.event);
		expect(f.card()).toBeUndefined();
		expect(f.client.listTurn).toHaveBeenCalledOnce();
	},
);

it.each([
	{ targets: [] },
	{ targets: [{ target: "selected", excerpt: "changed", version: 1, rating: null }] },
	{ targets: [{ target: "other", excerpt: "other", version: 0, rating: null }] },
])("does not restore a removed or changed target: %o", async (result) => {
	const f = fixture();
	await f.finish();
	f.events.get("session.execution.started")(f.event);
	f.client.listTurn.mockResolvedValueOnce(result);
	await f.finish();
	expect(f.card()).toBeUndefined();
	expect(f.client.listTurn).toHaveBeenCalledTimes(2);
});

it("shows a slow memory lookup in its own session until it ends", () => {
	const f = fixture();
	const send = (active, directory = "/checkout") =>
		f.events.get("lookup")({
			data: { sessionId: "here", active },
			location: { ...f.location, directory },
		});
	send(true, "/other");
	expect(f.card()).toBeUndefined();
	send(true);
	expect(f.card()).toEqual({ status: "Looking up memories…" });
	send(false);
	expect(f.card()).toBeUndefined();
});

it.each(["failed", "interrupted", "succeeded"])(
	"stops showing a lookup when the turn has %s without an update",
	async (outcome) => {
		const f = fixture("off");
		f.events.get("lookup")({ data: { sessionId: "here", active: true }, location: f.location });
		expect(f.card()).toEqual({ status: "Looking up memories…" });
		await f.events.get(`session.execution.${outcome}`)(f.event);
		expect(f.card()).toBeUndefined();
	},
);

it("keeps a feedback card when a late update says the lookup ended", async () => {
	const f = fixture();
	await f.finish();
	f.events.get("lookup")({ data: { sessionId: "here", active: false }, location: f.location });
	expect(f.card().excerpt).toBe("private");
});
