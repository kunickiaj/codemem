import plugin from "@opencode/plugin";
import ui from "@opencode/ui";

const reviewCounts = {
	missingStep: 0,
	deferred: 0,
	inactive: 0,
	repeated: 0,
	preferencesUnavailable: 0,
	suggestionUnavailable: 0,
	manualUnavailable: 0,
	manualEmpty: 0,
	rpcFailed: 0,
};
export const desktopReviewDiagnostics = () => ({ ...reviewCounts });

const labels = {
	useful: "Helpful",
	irrelevant: "Not helpful",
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
/** The item and unsent correction to bring back when the window regains focus. */
type Resume = { target: string; draft: string };
type Review = {
	resume?: Resume;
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

async function request(ctx: WindowContext, directory: string, method: string, input: object) {
	const response = await ctx.services.Server.RpcAsync("codemem.feedback", method, input, {
		server: "local",
		directory,
		timeout: 5,
	});
	if (response.ok) return response.json?.output ?? response.json;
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
		const output = await request(ctx, directory, method, input);
		if (valid(review)) return output;
	}

	return { editor, changed, valid, replace, rpc, current: () => current };
}

type State = ReturnType<typeof reviewState>;
async function showTargets(
	state: State,
	review: Review,
	preference: NonNullable<Review["preference"]>,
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
	const wanted = review.resume?.target;
	const sample = !wanted && (preference.mode === "active" || preference.mode === "intensive");
	const list = await state.rpc(
		review,
		"listTurn",
		sample ? { sampleBinding: preference.binding } : {},
	);
	if (!state.valid(review)) return;
	if (!Array.isArray(list?.targets)) {
		reviewCounts.manualUnavailable++;
		return;
	}
	const items: Target[] = list.targets;
	if (!items.length) reviewCounts.manualEmpty++;
	const index = Math.max(
		0,
		items.findIndex((item) => item.target === (wanted ?? list.suggested)),
	);
	const resumed = items[index]?.target === wanted ? review.resume : undefined;
	state.replace({
		...review,
		resume: undefined,
		preference,
		items,
		index,
		busy: false,
		status: items.length
			? (list.suggested && "Suggested for review") || ""
			: "Nothing to rate for this message. Codemem added no new memories, its review data wasn't saved, or training was turned off after it.",
	});
	if (resumed) state.editor.SetText(resumed.draft);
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
	return async function load(turn: Turn, change?: Change, toggle?: Toggle, resume?: Resume) {
		const review: Review = {
			resume,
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
			await showTargets(state, review, preference);
		} catch {
			// A lost reply does not mean a write failed. Only a new read can resolve it.
			reviewCounts.rpcFailed++;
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
		const change = { item, action, correction: correction || undefined };
		return load(review.turn, change, undefined, { target: item.target, draft: "" });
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
		isOpen: () => !!current(),
		focus: (focused: boolean) => {
			const review = current();
			if (!review) return;
			if (focused) return load(review.turn, undefined, undefined, review.resume);
			const item = review.items[review.index];
			// Memory text is hidden in the background and read again under current access rules.
			replace({
				turn: review.turn,
				items: [],
				index: 0,
				busy: true,
				status: "Return to this window to continue your review.",
				resume: item ? { target: item.target, draft: editor.Text() } : review.resume,
			});
		},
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
				onPress: () =>
					valid(review) && !busy ? load(turn, undefined, undefined, review.resume) : undefined,
			}),
			!!status && ui.text(status, { wrap: true }),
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
		ui.text(
			item.excerpt ?? "If Codemem missed something, select Something was missing. Otherwise, skip.",
			{ wrap: true },
		),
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

type Step = { sessionId: string; assistantId: string; directory: string };
type Offer = {
	turn: Turn;
	item: Target;
	assistantId: string;
	binding: string;
	correcting?: boolean;
	status?: "saving" | "hidden";
	unconfirmed?: boolean;
	error?: string;
};
type Choice = "useful" | "irrelevant" | "wrong" | "skip" | "correct" | "check";

function inlineCard(offer: Offer, editor: Editor, act: (action: Choice) => void) {
	const { item, correcting, status } = offer;
	if (status === "hidden") return null;
	if (status === "saving") return ui.text("Saving feedback…");
	if (offer.unconfirmed)
		return ui.col({ gap: 6 }, [
			ui.text("Couldn’t confirm feedback. Check before trying again.", { wrap: true }),
			ui.row({ wrap: true, gap: 6 }, [
				ui.button({ text: "Check feedback", onPress: () => act("check") }),
				ui.button({ text: "Skip", variant: "ghost", onPress: () => act("skip") }),
			]),
		]);
	return ui.col({ gap: 6, w: "full" }, [
		ui.text(
			item.replacement
				? "Was this Codemem replacement helpful?"
				: "Was this Codemem context helpful?",
			{ wrap: true },
		),
		ui.text(item.excerpt ?? "", { wrap: true, maxLines: 3 }),
		correcting &&
			ui.field({
				editor,
				label: "Correction",
				placeholder: "What should this say?",
				multiline: true,
			}),
		offer.error && ui.text(offer.error, { wrap: true }),
		ui.row({ wrap: true, gap: 6 }, [
			!correcting && ui.button({ text: "Helpful", onPress: () => act("useful") }),
			!correcting && ui.button({ text: "Not helpful", onPress: () => act("irrelevant") }),
			correcting
				? ui.button({ text: "Save correction", onPress: () => act("wrong") })
				: ui.button({ text: "Add correction", onPress: () => act("correct") }),
			ui.button({ text: "Skip", variant: "ghost", onPress: () => act("skip") }),
		]),
		ui.text("Feedback stays on this device.", { wrap: true }),
	]);
}

function inlineState(ctx: WindowContext, manual: ReturnType<typeof createReview>) {
	const changed = ctx.CreateSignal();
	const editor = ctx.CreateEditor("");
	editor.SetText("");
	const state: {
		focused: boolean;
		focus: number;
		step?: Step;
		deferred?: Step;
		pending?: Step;
		offer?: Offer;
		last?: string;
		/** The session whose prompt is waiting for a slow memory lookup. */
		lookup?: string;
	} = {
		focused: true,
		focus: 0,
	};
	function clear() {
		state.step = undefined;
		state.deferred = undefined;
		state.pending = undefined;
		state.offer = undefined;
		state.lookup = undefined;
		editor.SetText("");
		changed.Fire();
	}
	function active({ sessionId, directory }: Pick<Turn, "sessionId" | "directory">) {
		return state.focused && !manual.isOpen() && localSession(ctx, sessionId) === directory;
	}
	return { ctx, editor, changed, state, clear, active };
}

type Inline = ReturnType<typeof inlineState>;

function shouldSuggest({ state, active }: Inline, candidate: Step) {
	if (state.last === candidate.assistantId) {
		reviewCounts.repeated++;
		return false;
	}
	if (!state.focused) {
		reviewCounts.deferred++;
		state.deferred = candidate;
		return false;
	}
	if (!active(candidate)) {
		reviewCounts.inactive++;
		return false;
	}
	return true;
}

async function suggest(inline: Inline, candidate: Step) {
	if (!shouldSuggest(inline, candidate)) return;
	const { ctx, state, active, changed } = inline;
	const { sessionId, assistantId, directory } = candidate;
	state.last = assistantId;
	state.pending = candidate;
	try {
		const pref = await request(ctx, directory, "trainingPreferences", { sessionId });
		if (state.pending !== candidate) return;
		if (!isPreference(pref)) {
			reviewCounts.preferencesUnavailable++;
			return;
		}
		if (!pref.enabled) return;
		if (pref.mode !== "active" && pref.mode !== "intensive") return;
		if (!active(candidate)) {
			state.last = undefined;
			state.deferred = candidate;
			return;
		}
		const focus = state.focus;
		const result = await request(ctx, directory, "suggestTurn", {
			sessionId,
			assistantId,
			sampleBinding: pref.binding,
		});
		if (state.pending !== candidate) return;
		if (!result?.messageId || !result.item?.excerpt) {
			reviewCounts.suggestionUnavailable++;
			return;
		}
		state.offer = {
			assistantId,
			binding: pref.binding,
			turn: { sessionId, directory, messageId: result.messageId },
			item: result.item,
		};
		if (focus !== state.focus || !active(candidate)) return suspend(inline);
		changed.Fire();
	} catch {
		// An unavailable suggestion must not interrupt the conversation.
		reviewCounts.rpcFailed++;
	} finally {
		if (state.pending === candidate) state.pending = undefined;
	}
}

function suspend(inline: Inline) {
	const { state, changed } = inline;
	const offer = state.offer;
	if (!offer || offer.status === "saving") return;
	state.offer = { ...offer, item: { ...offer.item, excerpt: null }, status: "hidden" };
	changed.Fire();
	if (state.focused) return restore(inline, state.offer);
}

function matchesOffer(previous: Offer, result?: { messageId: string; item: Target }) {
	const item = result?.item;
	return (
		result?.messageId === previous.turn.messageId &&
		!!item?.excerpt &&
		item.target === previous.item.target &&
		item.version === previous.item.version &&
		item.attemptId === previous.item.attemptId &&
		!item.rating
	);
}

async function restore(inline: Inline, previous: Offer) {
	const { ctx, state, active, changed, clear } = inline;
	if (!active(previous.turn)) return clear();
	const { sessionId, directory, messageId } = previous.turn;
	const { target, version } = previous.item;
	const hidden: Offer = { ...previous, status: "hidden" };
	const current = () => state.offer === hidden && active(previous.turn);
	function unavailable() {
		if (state.offer === hidden && hidden.unconfirmed) failed(inline, hidden);
	}
	state.offer = hidden;
	changed.Fire();
	try {
		const result = await request(ctx, directory, "suggestTurn", {
			sessionId,
			assistantId: previous.assistantId,
			sampleBinding: previous.binding,
			resume: { messageId, target, version },
		});
		if (!current()) return;
		if (!result?.item) return unavailable();
		if (!matchesOffer(previous, result)) return;
		const pref = await request(ctx, directory, "trainingPreferences", { sessionId });
		if (!current()) return;
		if (!isPreference(pref)) return unavailable();
		if (
			!pref?.enabled ||
			pref.binding !== previous.binding ||
			!["active", "intensive"].includes(pref.mode)
		)
			return;
		state.offer = {
			...previous,
			item: result.item,
			status: undefined,
			unconfirmed: false,
			error: undefined,
		};
		changed.Fire();
	} catch {
		reviewCounts.rpcFailed++;
		unavailable();
	} finally {
		if (state.offer === hidden) clear();
	}
}

function failed({ state, changed }: Inline, current: Offer) {
	state.offer = {
		...current,
		item: { ...current.item, excerpt: null },
		status: undefined,
		unconfirmed: true,
	};
	changed.Fire();
}

async function act(inline: Inline, current: Offer, action: Choice) {
	const { ctx, state, active, clear, editor, changed } = inline;
	if (current !== state.offer || !active(current.turn)) return;
	if (action === "skip") return clear();
	if (action === "check") return restore(inline, current);
	if (current.status) return;
	if (action === "correct") {
		const correcting = { ...current, correcting: true };
		state.offer = correcting;
		changed.Fire();
		// The field exists only after this render. Choosing Add correction asks to type in it.
		task.defer(() => state.offer === correcting && editor.Focus());
		return;
	}
	const correction = action === "wrong" ? editor.Text().trim() : "";
	if (action === "wrong" && (!correction || correction.length > 2000)) {
		current.error = "Enter a correction of 1 to 2,000 characters.";
		changed.Fire();
		return;
	}
	const { directory, sessionId, messageId } = current.turn;
	const { target, version } = current.item;
	const saving: Offer = { ...current, item: { ...current.item, excerpt: null }, status: "saving" };
	state.offer = saving;
	changed.Fire();
	const result = await request(ctx, directory, "rateTurn", {
		sessionId,
		messageId,
		target,
		version,
		action,
		correction: correction || undefined,
	}).catch(() => {
		reviewCounts.rpcFailed++;
		return undefined;
	});
	if (state.offer !== saving) return;
	if (result?.saved) return clear();
	failed(inline, saving);
}

function watchTurns(inline: Inline) {
	const { ctx, state, clear } = inline;
	type TurnEvent = ServerEvent<{ sessionID: string; assistantMessageID?: string }>;
	function receive({ type, data }: TurnEvent) {
		const sessionId = data?.sessionID;
		if (!sessionId) return;
		const directory = localSession(ctx, sessionId);
		if (!directory) return;
		if (
			type === "session.execution.started" ||
			type === "session.execution.failed" ||
			type === "session.execution.interrupted" ||
			type === "session.deleted"
		)
			return clear();
		if (type === "session.step.ended" && data.assistantMessageID) {
			state.step = { sessionId, directory, assistantId: data.assistantMessageID };
		}
		const candidate = state.step;
		if (type !== "session.execution.succeeded") return;
		if (candidate?.sessionId !== sessionId || candidate.directory !== directory) {
			reviewCounts.missingStep++;
			return;
		}
		state.step = undefined;
		return suggest(inline, candidate);
	}
	for (const prefix of ["session.step.ended", "session.execution.", "session.deleted"]) {
		ctx.services.Server.OnEvent<TurnEvent["data"]>(prefix, { server: "local" }).Connect(receive);
	}
}

function lookupStatus() {
	return ui.row({ gap: 6 }, [ui.loader(), ui.text("Looking up memories…")]);
}

/** Show that a slow memory lookup is holding up the prompt, and hide a card once the next is sent. */
function watchLookups(inline: Inline) {
	const { ctx, state, changed, clear } = inline;
	const { Composer, Server } = ctx.services;
	type LookupEvent = ServerEvent<{ sessionId: string; active: boolean }>;
	Server.OnEvent<LookupEvent["data"]>("rpc.codemem.notifications.lookup", {
		server: "local",
	}).Connect(({ data }: LookupEvent) => {
		if (!localSession(ctx, data.sessionId)) return;
		state.lookup = data.active ? data.sessionId : undefined;
		changed.Fire();
	});
	// The event that ends a lookup may not arrive. watchTurns covers every other way a turn ends.
	Server.OnEvent<{ sessionID: string }>("session.execution.succeeded", {
		server: "local",
	}).Connect(({ data }) => {
		if (state.lookup !== data.sessionID) return;
		state.lookup = undefined;
		changed.Fire();
	});
	// Otherwise the card stays until the turn starts, and the new message slides over it.
	Composer.Submitted.Connect(({ sessionId }) => {
		if (sessionId && state.offer?.turn.sessionId === sessionId) clear();
	});
}

function inlineReview(ctx: WindowContext, manual: ReturnType<typeof createReview>) {
	const inline = inlineState(ctx, manual);
	const { editor, state, active, clear } = inline;
	watchTurns(inline);
	watchLookups(inline);
	ctx.AddSlot({
		id: "suggestion",
		at: "composer.before",
		render: (_, props) => {
			if (state.lookup && state.lookup === props.sessionId && localSession(ctx, state.lookup))
				return lookupStatus();
			const current = state.offer;
			if (
				!current ||
				props.draft ||
				current.turn.sessionId !== props.sessionId ||
				(props.directory && props.directory !== current.turn.directory) ||
				!active(current.turn)
			)
				return null;
			return inlineCard(current, editor, (action) => act(inline, current, action));
		},
	});
	return {
		clear,
		focus: (value: boolean) => {
			if (state.focused === value) return;
			state.focused = value;
			state.focus++;
			if (state.offer?.status === "saving") return;
			if (!value) return suspend(inline);
			if (state.offer) return restore(inline, state.offer);
			const candidate = state.deferred;
			state.deferred = undefined;
			if (candidate) return suggest(inline, candidate);
		},
	};
}

export default plugin.defineWindow((ctx) => {
	const review = createReview(ctx);
	const inline = inlineReview(ctx, review);
	const { App, Layout } = ctx.services;
	App.RouteChanged.Connect(() => {
		inline.clear();
		review.clear();
	});
	ctx.FocusChanged.Connect((focused) => {
		const reviewed = review.focus(focused);
		return Promise.all([reviewed, inline.focus(focused)]);
	});
	ctx.Disposing.Connect(() => {
		inline.clear();
		review.clear();
	});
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
	ctx.AddMenuItem({
		id: "review",
		menu: "session.message",
		title: "Review Codemem context",
		icon: "brain",
		when: (messageId, context) =>
			context?.role === "user" && !!messageId.trim() && !!localSession(ctx, context.sessionId),
		run: (messageId, context) => {
			const sessionId = context?.sessionId;
			const directory = sessionId && localSession(ctx, sessionId);
			if (!directory) return;
			inline.clear();
			Layout.OpenPanel("context", { sessionId });
			task.defer(() => Layout.Focus("refresh"));
			return review.load({ sessionId, messageId, directory });
		},
	});
});
