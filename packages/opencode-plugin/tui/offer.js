import { CodememNotifications } from "../rpc.js";
import { feedbackScope, locationOf, users } from "./review.js";

/** @param {import("@opencode/plugin/tui").Plugin.Context} ctx */
export function activeSession(ctx, sessionId) {
	const route = ctx.ui.router.current();
	const location = locationOf(ctx);
	return (
		route.type === "session" &&
		route.sessionID === sessionId &&
		!ctx.ui.panel.current() &&
		!!location?.directory &&
		ctx.data.session.get(sessionId)?.location.directory === location.directory
	);
}

function matches(ctx, sessionId, location) {
	const here = locationOf(ctx);
	return (
		!!here?.directory &&
		ctx.data.session.get(sessionId)?.location.directory === here.directory &&
		(!location ||
			(location.directory === here.directory && location.workspaceID === here.workspaceID))
	);
}

function composer(ctx, sessionId, publish) {
	let pending;
	let lookingUp = false;
	function clear() {
		lookingUp = false;
		pending?.dispose();
		pending = undefined;
		publish(undefined);
	}
	async function display(turn) {
		if (!turn || turn.done || turn.running || pending) return;
		const { messageId, location } = turn;
		const current = () =>
			activeSession(ctx, sessionId) &&
			matches(ctx, sessionId, location) &&
			users(ctx, sessionId).at(-1)?.id === messageId;
		if (!current()) return;
		try {
			const scope = feedbackScope(ctx, sessionId, current);
			pending = scope;
			const item = await suggestion(scope, turn);
			if (!scope.current()) return;
			if (!item) {
				turn.done = true;
				return;
			}
			turn.target = item.target;
			turn.version = item.version;
			publish(card(scope, turn, item, publish));
		} catch {
			// Passive review failures must not interrupt the composer.
		}
	}
	function lookup(active) {
		if (active) {
			clear();
			lookingUp = true;
			publish({ status: "Looking up memories…" });
		} else if (lookingUp) clear();
	}
	return { clear, display, lookup };
}

/** Show in the composer that a slow memory lookup is holding up the prompt. */
function watchLookups(ctx, views) {
	try {
		return ctx.client.rpc(CodememNotifications).events.on("lookup", ({ data, location }) => {
			if (!matches(ctx, data.sessionId, location)) return;
			views.get(data.sessionId)?.lookup(data.active);
		});
	} catch {
		// Without this event the prompt still runs, showing only OpenCode's own status.
		return () => {};
	}
}

/** Only live completions start sampling. Opening a session never replays history.
 * @param {import("@opencode/plugin/tui").Plugin.Context} ctx
 */
function subscribe(ctx, since, turns, views) {
	const start = ctx.data.on("session.execution.started", (event) => {
		const id = event.data.sessionID;
		const turn = turns.get(id);
		if (turn) turn.running = true;
		views.get(id)?.clear();
	});
	const finish = ctx.data.on("session.execution.succeeded", (event) => {
		const id = event.data.sessionID;
		if (!matches(ctx, id, event.location)) return;
		views.get(id)?.lookup(false);
		const message = users(ctx, id).at(-1);
		if (!message || !(message.time.created >= since)) return;
		const view = views.get(id);
		const previous = turns.get(id);
		if (previous?.messageId !== message.id) {
			view?.clear();
			turns.delete(id);
			turns.set(id, { messageId: message.id, location: { ...locationOf(ctx) } });
			if (turns.size > 64) turns.delete(turns.keys().next().value);
		} else {
			previous.running = false;
		}
		return view?.display(turns.get(id));
	});
	// A failed execution can resume a prior offer, never nominate a new turn.
	function resume(event) {
		const id = event.data.sessionID;
		// The event that ends a lookup may not have arrived.
		views.get(id)?.lookup(false);
		const turn = turns.get(id);
		if (!turn?.running || !matches(ctx, id, event.location)) return;
		turn.running = false;
		return views.get(id)?.display(turn);
	}
	const failed = ctx.data.on("session.execution.failed", resume);
	const interrupted = ctx.data.on("session.execution.interrupted", resume);
	const lookup = watchLookups(ctx, views);
	return () => {
		lookup();
		start();
		finish();
		failed();
		interrupted();
	};
}

export function watchOffers(ctx, since) {
	const turns = new Map();
	const views = new Map();
	const unsubscribe = subscribe(ctx, since, turns, views);
	return {
		attach(id, publish) {
			const view = composer(ctx, id, publish);
			views.set(id, view);
			void view.display(turns.get(id));
			return () => {
				view.clear();
				if (views.get(id) === view) views.delete(id);
			};
		},
		dispose() {
			unsubscribe();
			for (const view of views.values()) view.clear();
			views.clear();
			turns.clear();
		},
	};
}

async function suggestion(scope, turn) {
	const { messageId, target, version } = turn;
	const pref = await scope.call("trainingPreferences");
	if (!pref.enabled || !["active", "intensive"].includes(pref.mode)) return;
	const input = target ? { messageId } : { messageId, sampleBinding: pref.binding };
	const { suggested, targets } = await scope.call("listTurn", input);
	const wanted = target ?? suggested;
	if (!wanted) return;
	return targets.find(
		(item) =>
			item.target === wanted &&
			item.excerpt &&
			!item.rating &&
			(!target || item.version === version),
	);
}

async function correction(scope, tooLong) {
	const text = await scope.ctx.ui.dialog.prompt({
		title: "Correct this context privately",
		placeholder: "What should Codemem have supplied?",
	});
	if (!text?.trim()) return;
	if (!scope.current()) {
		scope.ctx.ui.toast.show({
			title: "Codemem",
			message: "Correction not saved. Open /codemem-review to try again.",
			variant: "warning",
		});
		return;
	}
	if (text.length > 2000) {
		tooLong();
		return;
	}
	return text.trim();
}

function card(scope, turn, { target, version, excerpt, replacement }, publish) {
	let busy = false;
	function dismiss(next) {
		turn.done = true;
		scope.dispose();
		publish(next);
	}
	async function save(action) {
		if (action === "skip") return dismiss();
		const change = { messageId: turn.messageId, target, version, action };
		if (action === "wrong") {
			change.correction = await correction(scope, () =>
				publish({ ...offer, status: "Use up to 2,000 characters for a correction." }),
			);
			if (!change.correction) return;
		}
		const result = await scope.call("rateTurn", change);
		if (!result.saved) throw new Error();
		if (scope.current()) dismiss();
	}
	async function choose(action) {
		if (busy || !scope.current()) return;
		busy = true;
		try {
			await save(action);
		} catch {
			if (scope.current()) dismiss({ status: "Rating unconfirmed. Check /codemem-review." });
		} finally {
			busy = false;
		}
	}
	const offer = { excerpt, replacement, choose, current: scope.current };
	return offer;
}
