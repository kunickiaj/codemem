/* The last step of the copy choice: what was stored, and the way back. */

import { useState } from "preact/hooks";
import { spaceOf } from "./copy-choice-text";
import type { ChoiceStep, NumberedCopy } from "./use-copy-choice";

type ChosenStep = Extract<ChoiceStep, { name: "chosen" }>;

function resultOf({ keep, setAside, shown }: ChosenStep): string {
	if (shown) {
		const newer = shown.newer ? ` ${shown.newer.name} has a newer text.` : "";
		return `${shown.copy.name} is shown on this device again.${newer}`;
	}
	const kept =
		setAside.length > 1
			? "The other copies are kept and still sync."
			: "The other copy is kept and still syncs.";
	return `This device now uses only ${keep.name}. ${kept}`;
}

export function ChosenBody({ step }: { step: ChosenStep }) {
	return (
		<>
			<p data-start-here="" role="status" tabIndex={-1}>
				{resultOf(step)}
			</p>
			{step.readsAgain && !step.shown ? (
				<p className="small">
					The next sync tries again to apply the changes that are listed because of these copies.
					Some can stay listed.
				</p>
			) : null}
		</>
	);
}

interface Showing {
	busy: boolean;
	onShow: (copy: NumberedCopy) => void;
	step: ChosenStep;
}

/** One button for each copy, once the person asks for them. */
function ShowOneOfThem({ busy, onShow, step: { setAside } }: Showing) {
	const [picking, setPicking] = useState(false);
	const offered = picking ? setAside : [];
	return (
		<div className="copy-choice-show">
			<button
				aria-expanded={picking}
				className="settings-button"
				disabled={busy}
				onClick={() => setPicking(!picking)}
				type="button"
			>
				Show another copy
			</button>
			{offered.map((copy) => (
				<button
					className="settings-button"
					disabled={busy}
					key={copy.id}
					onClick={() => onShow(copy)}
					type="button"
				>
					<span>
						Show {copy.name}: <bdi>{spaceOf(copy)}</bdi>
					</span>
				</button>
			))}
		</div>
	);
}

/** One other copy is shown again at once. With more of them, the person picks. */
function ShowAgain(showing: Showing) {
	const { setAside, shown } = showing.step;
	const [only, ...more] = setAside;
	if (!only) return null;
	if (more.length > 0 || shown) return <ShowOneOfThem {...showing} />;
	return (
		<button
			className="settings-button"
			disabled={showing.busy}
			onClick={() => showing.onShow(only)}
			type="button"
		>
			Show the other copy again
		</button>
	);
}

export function ChosenFooter({ onClose, ...showing }: Showing & { onClose: () => void }) {
	return (
		<>
			<ShowAgain {...showing} />
			<button className="settings-save" disabled={showing.busy} onClick={onClose} type="button">
				Close
			</button>
		</>
	);
}
