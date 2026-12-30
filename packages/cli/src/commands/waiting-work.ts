import * as p from "@clack/prompts";
import { type AdminWork, type AdminWorkProgress, createAdminWork } from "@codemem/core";

export const REQUEST_LIMIT =
	"The coordinator limits how many requests a device can send in a minute.";

function waitingText({ step, done, total }: AdminWorkProgress): string {
	const lines = [`${REQUEST_LIMIT} This continues in about a minute. To stop, press Ctrl+C.`];
	if (step === "checking") lines.push(`Spaces checked: ${done} of ${total}`);
	if (step === "removing") lines.push(`Spaces done: ${done} of ${total}`);
	return lines.join("\n");
}

/**
 * Lets a command wait for the coordinator's request limit, and says so on stderr. Ctrl+C ends the
 * process, so nothing is sent after it.
 */
export function waitingWork(): AdminWork {
	let wasWaiting = false;
	return createAdminWork({
		onProgress: (progress) => {
			if (progress.isWaiting && !wasWaiting)
				p.log.info(waitingText(progress), { output: process.stderr });
			wasWaiting = progress.isWaiting;
		},
	});
}
