import { CodememFeedback } from "../rpc.js";

export const panelName = "codemem.review";
export const locationOf = (ctx) => ctx.location ?? ctx.data.location.default();
export const users = (ctx, id) =>
	ctx.data.session.message
		.list(id)
		.filter((message) => message.type === "user" && message.id?.trim());

export function choices(item) {
	if (!item) return [];
	const actions =
		item.excerpt === null
			? [["m", "missing", "Something was missing"]]
			: [
					["h", "useful", "Helpful"],
					["n", "irrelevant", "Not helpful"],
					["w", "wrong", "Wrong"],
					["o", "outdated", "Outdated"],
				];
	if (item.replacement) actions.push(["r", "incorrect_replacement", "Incorrect replacement"]);
	if (item.rating) actions.push(["z", "undo", "Undo"]);
	return actions;
}

export function feedbackScope(ctx, sessionId, active) {
	const location = { ...locationOf(ctx) };
	const client = ctx.client.rpc(CodememFeedback);
	const lifetime = new AbortController();
	const current = () => {
		const here = locationOf(ctx);
		return (
			!lifetime.signal.aborted &&
			active() &&
			!!location.directory &&
			here?.directory === location.directory &&
			here.workspaceID === location.workspaceID
		);
	};
	async function call(method, input = {}) {
		if (!current()) throw new Error();
		const result = await client[method](
			{ sessionId, ...input },
			{
				location,
				signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)]),
			},
		);
		if (!current() || !result || result.unavailable) throw new Error();
		return result;
	}
	return { ctx, sessionId, call, current, dispose: () => lifetime.abort() };
}

export function createReview(ctx, sessionId, publish) {
	const scope = feedbackScope(ctx, sessionId, () => {
		const panel = ctx.ui.panel.current();
		return panel?.name === panelName && panel.sessionID === sessionId;
	});
	let state = {};
	function show(next) {
		state = next;
		publish(next);
	}
	const api = { ...scope, show, read: () => state };
	return {
		start: () => load(api, {}),
		dispose: scope.dispose,
		press: (key) => press(api, key),
	};
}

function preferences(call, toggle, mode) {
	if (!toggle) return call("trainingPreferences");
	if (mode) return call("setTraining", { enabled: true, binding: toggle.binding, mode });
	return call("setTraining", { enabled: !toggle.enabled, binding: toggle.binding });
}
function listInput(messageId, preference, change) {
	if (change || !["active", "intensive"].includes(preference.mode)) return { messageId };
	return { messageId, sampleBinding: preference.binding };
}
async function load(
	api,
	{ messageId = undefined, change = undefined, toggle = undefined, mode = undefined },
) {
	const { ctx, sessionId, call, current, show } = api;
	show({ busy: true, status: "Loading context…" });
	try {
		if (change) {
			const saved = await call("rateTurn", { messageId, ...change });
			if (saved.saved !== true) throw new Error();
		}
		const preference = await preferences(call, toggle, mode);
		if (!current()) return;
		if (!preference.enabled) {
			show({
				preference,
				status:
					"Interactive training is off. Enable it to review future turns across projects on this device.",
			});
			return;
		}
		await ctx.data.session.message.sync(sessionId);
		if (!current()) return;
		const turns = users(ctx, sessionId).map(({ id, text }) => ({ id, text: text.slice(0, 64) }));
		const id = messageId ?? turns.at(-1)?.id;
		const index = turns.findIndex((turn) => turn.id === id);
		if (index < 0) {
			show({ preference, status: "No matching user message. Refresh to review the latest turn." });
			return;
		}
		const { targets, suggested } = await call("listTurn", listInput(id, preference, change));
		if (!current()) return;
		const itemIndex = Math.max(
			0,
			targets.findIndex((item) => item.target === (change?.target ?? suggested)),
		);
		show({
			preference,
			turns,
			index,
			targets,
			itemIndex,
			status: reviewStatus(targets, suggested),
		});
	} catch {
		if (current())
			show({
				messageId,
				status: "Context unavailable. Check the local Viewer and refresh before editing.",
			});
	}
}

function reviewStatus(targets, suggested) {
	if (!targets.length)
		return "Nothing to rate for this message. Codemem added no new memories, its review data wasn't saved, or training was turned off after it.";
	return suggested ? "Suggested for review" : "";
}
function cycleMode(api, messageId, preference) {
	if (!preference?.enabled) return;
	const mode = { on_demand: "active", active: "intensive", intensive: "on_demand" }[
		preference.mode ?? "on_demand"
	];
	return load(api, { messageId, toggle: preference, mode });
}
async function press(api, key) {
	const { current, read } = api;
	const state = read();
	if (!current() || state.busy) return;
	const { turns, index, preference } = state;
	const messageId = turns?.[index]?.id ?? state.messageId;
	if (key === "f") return load(api, { messageId });
	if (key === "t" && preference) return load(api, { toggle: preference });
	if (key === "v") return cycleMode(api, messageId, preference);
	if (!turns || !messageId) return;
	if (key === "left" || key === "right") {
		const turn = turns[index + (key === "left" ? -1 : 1)];
		if (turn) return load(api, { messageId: turn.id });
		return;
	}
	return itemKey(api, state, messageId, key);
}

function itemKey(api, state, messageId, key) {
	const { targets, itemIndex } = state;
	const { ctx, sessionId, show } = api;
	const item = targets[itemIndex];
	if (!item) return;
	if (["j", "k", "s"].includes(key)) {
		const next = itemIndex + (key === "k" ? -1 : 1);
		if (targets[next]) show({ ...state, itemIndex: next, correction: undefined, status: "" });
		else if (key === "s") ctx.ui.panel.close();
		return;
	}
	if (key === "c") return correction(api, state);
	const action = choices(item).find(([bind]) => bind === key)?.[1];
	if (!action) return;
	if (!users(ctx, sessionId).some((turn) => turn.id === messageId)) {
		show({ status: "Message unavailable. Refresh to review the latest turn." });
		return;
	}
	const change = { target: item.target, version: item.version, action };
	if (state.correction && action !== "undo") change.correction = state.correction;
	return load(api, { messageId, change });
}

async function correction(api, state) {
	const text = await api.ctx.ui.dialog.prompt({
		title: "Optional local correction",
		placeholder: "Add a correction before rating",
	});
	if (!api.current() || api.read() !== state || typeof text !== "string") return;
	if (text.length > 2000) {
		api.show({ ...state, status: "Correction too long. Use up to 2,000 characters." });
		return;
	}
	api.show({
		...state,
		correction: text.trim(),
		status: text.trim() ? "Correction ready. Choose a rating." : "",
	});
}
