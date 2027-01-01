import type { CopyText } from "@codemem/core";
import type { ComponentChildren } from "preact";
import { factsOf, shownText, spaceOf, titleOf } from "./copy-choice-text";
import type { NumberedCopy } from "./use-copy-choice";

const TEXT_LABELS: Record<keyof CopyText, string> = {
	kind: "Kind",
	title: "Title",
	subtitle: "Subtitle",
	body_text: "Text",
	narrative: "Narrative",
	facts: "Facts",
	concepts: "Concepts",
	files_read: "Files read",
	files_modified: "Files changed",
	tags_text: "Tags",
};

function CopySummary({ copy }: { copy: NumberedCopy }) {
	return (
		<span className="sync-dialog-choice-copy">
			<strong>
				{copy.name}: <bdi>{spaceOf(copy)}</bdi>
			</strong>
			{copy.text ? <bdi>{titleOf(copy)}</bdi> : null}
			<span className="small">{factsOf(copy).join(". ")}.</span>
		</span>
	);
}

interface Picking {
	disabled: boolean;
	onSelect: (id: number) => void;
	selectedId: number | null;
}

/** Only a copy that can be chosen has a control. */
function PickerCopy({ copy, disabled, onSelect, selectedId }: Picking & { copy: NumberedCopy }) {
	if (copy.answer !== "choice")
		return (
			<div className="copy-choice-other">
				<CopySummary copy={copy} />
			</div>
		);
	return (
		<label className="sync-dialog-radio-option">
			<input
				checked={copy.id === selectedId}
				disabled={disabled}
				name="copyChoice"
				onChange={() => onSelect(copy.id)}
				type="radio"
				value={copy.id}
			/>
			<CopySummary copy={copy} />
		</label>
	);
}

/** Every copy, also those that can't be chosen. */
export function CopyPicker({ copies, ...picking }: Picking & { copies: readonly NumberedCopy[] }) {
	return (
		<fieldset className="sync-dialog-radio-list">
			<legend className="sr-only">Copies of this memory</legend>
			{copies.map((copy) => (
				<PickerCopy copy={copy} key={copy.id} {...picking} />
			))}
		</fieldset>
	);
}

/** The full text of each copy in use, one after the other. Each heading takes the focus, so that the
 * keyboard can scroll long texts. */
export function CopyTexts({
	copies,
	selectedId,
}: {
	copies: readonly NumberedCopy[];
	selectedId: number;
}) {
	return (
		<>
			{copies.map((copy) => (
				<details className="copy-choice-text" key={copy.id} open>
					<summary>
						<h3>
							{copy.name}: <bdi>{spaceOf(copy)}</bdi>
							{copy.id === selectedId ? " (your choice)" : ""}
						</h3>
					</summary>
					{copy.text ? <TextFields text={copy.text} /> : <p>{factsOf(copy)[0]}.</p>}
				</details>
			))}
		</>
	);
}

function TextFields({ text }: { text: CopyText }): ComponentChildren {
	const fields = Object.entries(TEXT_LABELS) as Array<[keyof CopyText, string]>;
	return (
		<dl>
			{fields
				.filter(([field]) => text[field])
				.map(([field, label]) => (
					<div key={field}>
						<dt>{label}</dt>
						<dd dir="auto">{text[field].split("\n").map(shownText).join("\n")}</dd>
					</div>
				))}
		</dl>
	);
}
