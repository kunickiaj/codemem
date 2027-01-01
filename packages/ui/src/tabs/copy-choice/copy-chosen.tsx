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

/** One other copy is shown again at once. With more of them, the person picks. */
export function ChosenFooter({
	busy,
	onClose,
	onShow,
	step: { setAside, shown },
}: {
	busy: boolean;
	onClose: () => void;
	onShow: (copy: NumberedCopy) => void;
	step: ChosenStep;
}) {
	const [picking, setPicking] = useState(false);
	const [only, ...more] = setAside;
	const isOnlyOther = only !== undefined && more.length === 0 && !shown;
	return (
		<>
			{isOnlyOther ? (
				<button
					className="settings-button"
					disabled={busy}
					onClick={() => onShow(only)}
					type="button"
				>
					Show the other copy again
				</button>
			) : null}
			{only && !isOnlyOther ? (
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
					{picking
						? setAside.map((copy) => (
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
							))
						: null}
				</div>
			) : null}
			<button className="settings-save" disabled={busy} onClick={onClose} type="button">
				Close
			</button>
		</>
	);
}
