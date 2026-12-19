// Synthetic subjects held out from the initial discovery replay. Freeze both
// questions before inference. Once scored, these cases are regression data.
export const routingQuestions = {
	baseline:
		"Are the two engineering notes clearly unrelated? Answer no if they may concern the same setting, change, plan, conflict or history, or if uncertain.",
	subject:
		"Do these notes describe independent engineering decisions? Answer yes only when neither note could change how someone applies the other. Shared generic words alone do not connect decisions. Answer no for renamed concepts, exceptions, proposals, reversals, or uncertainty.",
};

// Each group describes one prior decision, a replacement, a related note
// and two independent decisions. Only the two note strings go to the model.
const groups = [
	[
		"Print receipts on A4 paper.",
		"The receipt printer now defaults to Letter.",
		"Thermal receipts are exempt from the paper size rule.",
		"Print the compiler version on startup.",
		"The calendar starts on Monday.",
	],
	[
		"Store map coordinates in degrees.",
		"Map points now use radians.",
		"Converting latitude to radians is under discussion.",
		"Store receipts include tax.",
		"Audio clips fade out after playback.",
	],
	[
		"Deliver the digest at noon UTC.",
		"The daily summary email moved from noon to midnight UTC.",
		"Weekend digests still arrive at noon.",
		"The artifact digest uses hexadecimal.",
		"The drawing tool snaps to corners.",
	],
	[
		"Stop the conveyor when the cover opens.",
		"Opening the cover now slows the belt instead of stopping it.",
		"The cover sensor failed during a conveyor drill.",
		"Cover images must be square.",
		"The glossary sorts by spelling.",
	],
	[
		"The spell checker ignores capitalized words.",
		"The dictionary lookup now includes uppercase words too.",
		"Ignore the proposed change to capitalization checks.",
		"The disk checker reports bad sectors.",
		"The thermostat samples every second.",
	],
	[
		"Compress nightly archives with gzip.",
		"Nightly backups switched from gzip to zstd.",
		"Restoring older archives still needs gzip.",
		"The archive tab sorts messages by sender.",
		"The timer displays tenths of a second.",
	],
	[
		"Allow two guests per dinner reservation.",
		"The dinner party limit rose from two to six.",
		"Do children count toward the dinner guest cap?",
		"Reserve two cores for video transcoding.",
		"The telescope tracks Jupiter.",
	],
	[
		"Render subtitles in white.",
		"Captions now use yellow instead of white.",
		"The subtitle color proposal was withdrawn.",
		"The renderer for invoices rounds tax up.",
		"The warehouse scanner beeps twice.",
	],
] as const;

export const routingHoldout = groups.flatMap(([prior, change, related, overlap, separate]) =>
	[change, related, overlap, separate].map((note) => ({
		input: `${prior} | ${note}`,
		change: note === change,
		independent: note === overlap || note === separate,
	})),
);

export function scoreRouting(scores: readonly (number | null)[], threshold: 0.95 | 0.5) {
	if (scores.length !== routingHoldout.length) throw new Error("Incomplete routing holdout");
	let skipped = 0;
	let missedChanges = 0;
	let missedOther = 0;
	let unavailable = 0;
	for (const [index, trial] of routingHoldout.entries()) {
		const score = scores[index];
		if (score == null || !Number.isFinite(score) || score < 0 || score > 1) {
			unavailable++;
			continue;
		}
		if (score < threshold) continue;
		skipped++;
		if (trial.change) missedChanges++;
		else if (!trial.independent) missedOther++;
	}
	return { skipped, escalated: scores.length - skipped, missedChanges, missedOther, unavailable };
}
