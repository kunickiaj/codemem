import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { choices, createReview, panelName } from "./review.js";

const plain = (text) => text.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ");

function contextLines(item) {
	if (item.excerpt !== null)
		return [
			item.replacement ? "Replacement supplied by Codemem" : "Supplied by Codemem",
			plain(item.excerpt),
		];
	const label =
		item.empty === true
			? "Codemem found no memories for this attempt."
			: "Feedback for the whole attempt";
	return [label, "Was anything missing?"];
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
		lines.push(...contextLines(item));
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
		);
	lines.push("f Refresh  Esc Close");
	return lines.join("\n\n");
}

export function panelKeys(panel, review) {
	return [
		{ bind: "escape", run: () => panel.close() },
		...["left", "right", "j", "k", "s", "c", "t", "v", "f", "u", "i", "w", "o", "m", "r", "z"].map(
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

export function registerReview(ctx) {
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
	return stop;
}
