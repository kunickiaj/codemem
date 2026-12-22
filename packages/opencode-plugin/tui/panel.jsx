import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { activeSession, watchOffers } from "./offer.js";
import { choices, createReview, panelName } from "./review.js";

const plain = (text) => text.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, " ");

function itemContent(item, targets) {
	if (item.excerpt !== null)
		return [
			item.replacement ? "Replacement supplied by Codemem" : "Supplied by Codemem",
			plain(item.excerpt),
		];
	if (item.empty === true)
		return [
			"Codemem found no memories for this attempt.",
			"If Codemem missed something, press m. Otherwise, press s to skip.",
		];
	const lines = [];
	if (!targets.some((t) => t.attemptId === item.attemptId && t.excerpt))
		lines.push("No reviewable items in this attempt.");
	return [...lines, "If Codemem missed something, press m. Otherwise, press s to skip."];
}

export function content(state) {
	const { turns, index, targets, itemIndex, preference, status } = state;
	const item = targets?.[itemIndex];
	const lines = ["Codemem · Review context"];
	if (turns) lines.push(`← → Turn ${index + 1}/${turns.length} · ${plain(turns[index].text)}`);
	if (item) {
		const attempts = [...new Set(targets.map((t) => t.attemptId))];
		lines.push(
			`Attempt ${attempts.indexOf(item.attemptId) + 1}/${attempts.length} · Item ${itemIndex + 1}/${targets.length}`,
		);
		lines.push(...itemContent(item, targets));
		if (item.rating)
			lines.push(`Rating: ${choices(item).find(([, action]) => action === item.rating)?.[2]}`);
		lines.push(
			choices(item)
				.map(([key, , label]) => `${key} ${label}`)
				.join("  "),
		);
		lines.push("j/k Next/previous  s Skip  c Correction");
	}
	if (status) lines.push(status);
	if (preference) lines.push(`t Turn ${preference.enabled ? "off" : "on"} interactive training`);
	if (preference?.enabled)
		lines.push(
			`v Change mode · ${{ on_demand: "On demand", active: "Active", intensive: "Intensive" }[preference.mode ?? "on_demand"]}`,
			"Review includes shared and synced memories you can read. Ratings stay on this device.",
		);
	lines.push("f Refresh  Esc Close");
	return lines.join("\n\n");
}

export function panelKeys(panel, review) {
	return [
		{ bind: "escape", run: () => panel.close() },
		...["left", "right", "j", "k", "s", "c", "t", "v", "f", "h", "n", "w", "o", "m", "r", "z"].map(
			(bind) => ({ bind, run: () => review.press(bind) }),
		),
	];
}

function Review({ ctx, panel, id }) {
	const [state, setState] = createSignal({});
	const review = createReview(ctx, id, setState);
	onCleanup(review.dispose);
	onMount(() => void review.start());
	ctx.keymap.layer(() => ({
		commands: panelKeys(panel, review),
	}));
	return (
		<scrollbox flexGrow={1}>
			<text wrapMode="word">{content(state())}</text>
		</scrollbox>
	);
}

function Action({ label, renderer, run }) {
	let press;
	const selected = () => renderer.getSelection()?.getSelectedText();
	function onMouse(event) {
		if (event.type === "down") {
			press = event.button === 0 && !selected() ? { x: event.x, y: event.y } : undefined;
			return;
		}
		if (event.type === "move" || event.type === "over") return;
		const down = press;
		press = undefined;
		if (
			event.type === "up" &&
			down &&
			event.button === 0 &&
			down.x === event.x &&
			down.y === event.y &&
			!selected()
		)
			void run();
	}
	return (
		<box onMouse={onMouse}>
			<text>[{label}]</text>
		</box>
	);
}

// "[Helpful] [Not helpful] [Add correction] [Skip]" on one row.
const CONTROLS_WIDTH = 47;

function fits(text, width, height) {
	// Reserve one row for controls and at most two for the complete prompt.
	// Non-ASCII glyphs can take two cells, including at a wrap boundary.
	if (!(width >= CONTROLS_WIDTH && height >= 16)) return false;
	let cells = 0;
	for (const char of text) {
		cells += char.codePointAt(0) < 128 ? 1 : 2;
		if (cells > 2 * (width - 1)) return false;
	}
	return true;
}

function offerBody(card, renderer, size) {
	const { width, height } = size;
	const label = card.replacement ? "Replacement" : "Context";
	const text = `Codemem · Private feedback · ${label} · ${plain(card.excerpt ?? "")}`;
	if (!fits(text, width, height)) {
		return (
			<box flexDirection="row" gap={1} height={1}>
				<text wrapMode="none">{width >= 38 ? `${label} · ` : ""}/codemem-review</text>
				<Action renderer={renderer} label="Skip" run={() => card.choose("skip")} />
			</box>
		);
	}
	return (
		<box flexDirection="column">
			<text wrapMode="char">{text}</text>
			<box flexDirection="row" gap={1}>
				<Action renderer={renderer} label="Helpful" run={() => card.choose("useful")} />
				<Action renderer={renderer} label="Not helpful" run={() => card.choose("irrelevant")} />
				<Action renderer={renderer} label="Add correction" run={() => card.choose("wrong")} />
				<Action renderer={renderer} label="Skip" run={() => card.choose("skip")} />
			</box>
		</box>
	);
}

function InlineOffer({ ctx, id, offers }) {
	const [offer, setOffer] = createSignal();
	const [size, setSize] = createSignal({ width: 0, height: 0 });
	let columns = 0;
	function resize() {
		setSize({ width: Math.min(columns, ctx.renderer.width), height: ctx.renderer.height });
	}
	function measure() {
		if (columns === this.width) return;
		columns = this.width;
		resize();
	}
	ctx.renderer.on("resize", resize);
	onCleanup(() => ctx.renderer.off("resize", resize));
	onCleanup(offers.attach(id, setOffer));
	return (
		<Show keyed when={offer()?.current?.() !== false && offer()}>
			{(card) => (
				<box width="100%" flexDirection="column" onSizeChange={measure}>
					<Show when={card.excerpt}>{offerBody(card, ctx.renderer, size())}</Show>
					<Show when={card.status}>
						<text wrapMode="none">{card.status}</text>
					</Show>
				</box>
			)}
		</Show>
	);
}

export function registerReview(ctx) {
	const offers = watchOffers(ctx, Date.now());
	const stop = ctx.ui.slot({
		append: "session.panel",
		render: (panel) => (
			<Show keyed when={panel.name === panelName && panel.sessionID}>
				{(id) => <Review ctx={ctx} panel={panel} id={id} />}
			</Show>
		),
	});
	ctx.keymap.layer(() => ({
		mode: "global",
		commands: [
			{
				id: panelName,
				title: "Review Codemem context",
				palette: true,
				slash: { name: "codemem-review" },
				run: () => {
					ctx.ui.panel.open(panelName);
				},
			},
		],
	}));
	const stopOffers = ctx.ui.slot({
		append: "session.composer.top",
		render: (input) => (
			<Show keyed when={activeSession(ctx, input.sessionID) && input.sessionID}>
				{(id) => <InlineOffer ctx={ctx} id={id} offers={offers} />}
			</Show>
		),
	});
	return () => {
		offers.dispose();
		stopOffers();
		stop();
	};
}
