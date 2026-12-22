import plugin from "@opencode/plugin";
import ui from "@opencode/ui";

const labels = {
	useful: "Useful",
	irrelevant: "Irrelevant",
	wrong: "Wrong",
	outdated: "Outdated",
	incorrect_replacement: "Incorrect replacement",
	missing: "Something was missing",
	undo: "Undo",
};
type Action = keyof typeof labels;
type Target = {
	target: string;
	version: number;
	attemptId: string;
	excerpt: string | null;
	empty?: true;
	replacement: boolean;
	rating: Action | null;
};
type Turn = { sessionId: string; directory: string; messageId: string };
type Mode = "on_demand" | "active" | "intensive";
const nextMode = { on_demand: "active", active: "intensive", intensive: "on_demand" } as const;
const modeNames = { on_demand: "On demand", active: "Active", intensive: "Intensive" };
type Review = {
	turn: Turn;
	preference?: { enabled: boolean; binding: string; mode?: Mode | "off" };
	items: Target[];
	index: number;
	status: string;
	busy: boolean;
};

function actions(item: Target) {
	const options: Action[] =
		item.excerpt === null ? ["missing"] : ["useful", "irrelevant", "wrong", "outdated"];
	if (item.replacement) options.push("incorrect_replacement");
	if (item.rating) options.push("undo");
	return options;
}

function localSession(ctx: WindowContext, sessionId: string) {
	const { App, Server } = ctx.services;
	const route = App.Route();
	// Desktop 2.6.4 reports the native server key here, not its storage scope.
	if (route.kind !== "session" || route.server !== "sidecar" || route.sessionId !== sessionId)
		return;
	if (!Server.IsLocal() || !Server.RpcAsync) return;
	return route.directory;
}

function reviewState(ctx: WindowContext) {
	const changed = ctx.CreateSignal();
	const editor = ctx.CreateEditor();
	editor.SetText("");
	let current: Review | undefined;
	const valid = (review: Review) =>
		current === review && localSession(ctx, review.turn.sessionId) === review.turn.directory;

	function replace(next?: Review) {
		current = next;
		editor.SetText("");
		changed.Fire();
	}

	async function rpc(review: Review, method: string, fields: object = {}) {
		const { sessionId, messageId, directory } = review.turn;
		const input = method.endsWith("Turn")
			? { sessionId, messageId, ...fields }
			: { sessionId, ...fields };
		const response = await ctx.services.Server.RpcAsync("codemem.feedback", method, input, {
			server: "local",
			directory,
			timeout: 5,
		});
		if (!valid(review) || !response.ok) return;
		return response.json?.output ?? response.json;
	}

	return { editor, changed, valid, replace, rpc, current: () => current };
}

type State = ReturnType<typeof reviewState>;
async function showTargets(
	state: State,
	review: Review,
	preference: NonNullable<Review["preference"]>,
	target?: string,
) {
	if (!preference.enabled) {
		state.replace({
			...review,
			preference,
			busy: false,
			status:
				"Interactive training is off. Turn it on to review future messages across projects on this device.",
		});
		return;
	}
	const sample = !target && (preference.mode === "active" || preference.mode === "intensive");
	const list = await state.rpc(
		review,
		"listTurn",
		sample ? { sampleBinding: preference.binding } : {},
	);
	if (!state.valid(review) || !Array.isArray(list?.targets)) return;
	const items: Target[] = list.targets;
	const index = Math.max(
		0,
		items.findIndex((item) => item.target === (target ?? list.suggested)),
	);
	state.replace({
		...review,
		preference,
		items,
		index,
		busy: false,
		status: items.length
			? (list.suggested && "Suggested for review") || ""
			: "Review data unavailable for this message. Try another message or refresh.",
	});
}

function isPreference(value?: Review["preference"]) {
	return typeof value?.enabled === "boolean" && typeof value.binding === "string";
}

type Change = { item: Target; action: Action; correction?: string };
async function save(state: State, review: Review, change: Change) {
	const {
		item: { target, version },
		action,
		correction,
	} = change;
	const saved = await state.rpc(review, "rateTurn", { target, version, action, correction });
	return state.valid(review) && saved?.saved === true;
}

type Toggle = NonNullable<Review["preference"]> & { next?: Mode };
function preferences(state: State, review: Review, toggle?: Toggle) {
	if (!toggle) return state.rpc(review, "trainingPreferences");
	if (toggle.next)
		return state.rpc(review, "setTraining", {
			binding: toggle.binding,
			enabled: true,
			mode: toggle.next,
		});
	return state.rpc(review, "setTraining", { binding: toggle.binding, enabled: !toggle.enabled });
}

function loader(state: State) {
	const { valid, replace } = state;
	return async function load(turn: Turn, change?: Change, toggle?: Toggle) {
		const review = {
			turn,
			items: [],
			index: 0,
			busy: true,
			status: change ? "Saving feedback…" : "Loading context…",
		};
		replace(review);
		try {
			if (change && !(await save(state, review, change))) return;
			if (!valid(review)) return;
			const preference = await preferences(state, review, toggle);
			if (!valid(review) || !isPreference(preference)) return;
			await showTargets(state, review, preference, change?.item.target);
		} catch {
			// A lost reply does not mean a write failed. Only a new read can resolve it.
		} finally {
			if (valid(review))
				replace({
					...review,
					busy: false,
					status: "Context unavailable. Check the local Viewer and refresh before editing.",
				});
		}
	};
}

function createReview(ctx: WindowContext) {
	const state = reviewState(ctx);
	const { editor, changed, valid, replace, current } = state;
	const load = loader(state);
	function rate(review: Review, item: Target, action: Action) {
		if (!valid(review)) return;
		const correction = action === "undo" ? "" : editor.Text().trim();
		if (correction.length > 2000) {
			review.status = "Shorten the correction to 2,000 characters.";
			changed.Fire();
			return;
		}
		return load(review.turn, { item, action, correction: correction || undefined });
	}

	function move(review: Review, index: number) {
		if (!valid(review)) return;
		if (index === review.items.length) {
			replace();
			ctx.services.Layout.ClosePanel("context", { sessionId: review.turn.sessionId });
			return;
		}
		if (!review.items[index]) return;
		replace({ ...review, index, status: "" });
	}

	return {
		render: panel(state, load, rate, move),
		load,
		clear: (sessionId?: string) => {
			if (current() && (!sessionId || current()?.turn.sessionId === sessionId)) replace();
		},
	};
}

function panel(
	{ current, valid, editor }: State,
	load: ReturnType<typeof loader>,
	rate: (review: Review, item: Target, action: Action) => void,
	move: (review: Review, index: number) => void,
) {
	return function render(props: PanelProps) {
		const review = current();
		if (
			!props.active ||
			!review ||
			!valid(review) ||
			props.sessionId !== review.turn.sessionId ||
			props.directory !== review.turn.directory
		)
			return null;
		const { items, index, status, busy, turn, preference } = review;
		const item = items[index];
		const mode = preference?.mode && preference.mode !== "off" ? preference.mode : "on_demand";
		return ui.col({ w: "full", h: "full", scrollY: true, pad: 12, gap: 10 }, [
			ui.button({
				key: "refresh",
				text: "Refresh context",
				help: busy ? "Loading context…" : undefined,
				onPress: () => (valid(review) && !busy ? load(turn) : undefined),
			}),
			status && ui.text(status, { wrap: true }),
			preference &&
				ui.button({
					text: preference.enabled
						? "Turn off interactive training"
						: "Turn on interactive training",
					onPress: () => (valid(review) ? load(turn, undefined, preference) : undefined),
				}),
			preference?.enabled &&
				ui.button({
					text: `${modeNames[mode]} · Switch to ${modeNames[nextMode[mode]]}`,
					onPress: () =>
						valid(review)
							? load(turn, undefined, { ...preference, next: nextMode[mode] })
							: undefined,
				}),
			item &&
				card(
					item,
					review,
					props.width,
					editor,
					(action) => rate(review, item, action),
					(next) => move(review, next),
				),
		]);
	};
}

function contextLabel(item: Target) {
	if (item.excerpt !== null)
		return item.replacement ? "Replacement supplied by Codemem" : "Context supplied by Codemem";
	if (item.empty === true) return "Codemem found no memories for this attempt.";
	return "Feedback for the whole attempt";
}

function card(
	item: Target,
	review: Review,
	width: number,
	editor: Editor,
	rate: (action: Action) => void,
	move: (index: number) => void,
) {
	const { items, index } = review;
	const attempt = [...new Set(items.map((entry) => entry.attemptId))].indexOf(item.attemptId) + 1;
	const stack = width < 320 ? ui.col : ui.row;
	return ui.col({ gap: 10, w: "full" }, [
		ui.text(`Attempt ${attempt} · Item ${index + 1} of ${items.length}`),
		ui.text(contextLabel(item), { wrap: true }),
		ui.text(item.excerpt ?? "Was anything missing from this attempt?", { wrap: true }),
		item.rating && ui.text(`Your rating: ${labels[item.rating]}`, { wrap: true }),
		ui.field({
			editor,
			label: "Optional correction",
			placeholder: "Optional correction",
			multiline: true,
		}),
		ui.text("Feedback stays on this device.", { wrap: true }),
		stack(
			{ wrap: true, gap: 6 },
			actions(item).map((action) =>
				ui.button({
					key: action,
					text: labels[action],
					pressed: item.rating === action,
					onPress: () => rate(action),
				}),
			),
		),
		stack({ gap: 6 }, [
			ui.button({ text: "Previous", disabled: index === 0, onPress: () => move(index - 1) }),
			ui.button({ text: "Skip", onPress: () => move(index + 1) }),
		]),
	]);
}

export default plugin.defineWindow((ctx) => {
	const review = createReview(ctx);
	const { App, Layout } = ctx.services;
	App.RouteChanged.Connect(() => review.clear());
	ctx.FocusChanged.Connect((focused) => {
		if (!focused) review.clear();
	});
	ctx.Disposing.Connect(() => review.clear());
	ctx.AddPanel({
		id: "context",
		title: "Review Codemem context",
		transient: true,
		launcher: false,
		mobile: { title: "Review Codemem context", kind: "drawer", order: 30 },
		onClose: (props) => review.clear(props.sessionId),
		render: (_, props) =>
			review.render(props) ??
			ui.text("Choose Review Codemem context on one of your messages.", { wrap: true }),
	});
	ctx.AddSlot({
		id: "review",
		at: "session.message.menu",
		render: (_, { role, sessionId, messageId }) => {
			if (role !== "user" || !messageId.trim() || !sessionId.trim()) return null;
			const directory = localSession(ctx, sessionId);
			if (!directory) return null;
			return ui.button({
				text: "Review Codemem context",
				variant: "ghost",
				onPress: () => {
					if (localSession(ctx, sessionId) !== directory) return;
					Layout.OpenPanel("context", { sessionId });
					task.defer(() => Layout.Focus("refresh"));
					return review.load({ sessionId, messageId, directory });
				},
			});
		},
	});
});
