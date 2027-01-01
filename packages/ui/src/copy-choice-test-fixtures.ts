/* Copies of one memory, as the Viewer's server describes them. */
import type { ComparedCopies, CopyWithAnswer } from "./lib/api/copy-choice";

export const SHOWN = "a".repeat(64);
const EMPTY = {
	kind: "discovery",
	title: "Deploy steps",
	subtitle: "",
	body_text: "",
	narrative: "",
	facts: "",
	concepts: "",
	files_read: "",
	files_modified: "",
	tags_text: "",
};

export function copyOf(
	id: number,
	space: string,
	body: string | null,
	fields: Partial<CopyWithAnswer> = {},
): CopyWithAnswer {
	return {
		id,
		title: body === null ? "" : EMPTY.title,
		state: body === null ? "forgotten" : "live",
		written_here: false,
		space: { id: `space-${id}`, label: space },
		updated_at: "2026-12-30T10:00:00.000Z",
		text: body === null ? null : { ...EMPTY, body_text: body },
		answer: body === null ? "not_in_use" : "choice",
		better_for_sync: null,
		...fields,
	};
}

export const compared = (texts_differ: boolean, ...copies: CopyWithAnswer[]): ComparedCopies => ({
	status: "copies",
	copies,
	texts_differ,
	shown: SHOWN,
});
