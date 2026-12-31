/**
 * Whether this device takes an arriving memory into a Space, by its own Project records (ADR 0009
 * Decision 5). Changes, snapshot items and the Space a planned move writes to all ask here, so
 * they can't come to different answers. Each caller waits in its own way: a change holds the read
 * position, and a snapshot applies nothing.
 */
import { arrivalRefusal, type ProjectSpaceRules } from "./project-space-send.js";

export interface Arrival {
	/** Whether the item stores content. A deletion doesn't, and the records never stop it. */
	content: boolean;
	/** The Space the item would be written to. */
	scopeId: string | null | undefined;
	/** The Project the item names. */
	project: unknown;
	/**
	 * The Project to use when the item names none. Only a change has one, from the copy it edits:
	 * older versions send changes without the name. Without this, an item with no name is refused.
	 */
	storedProject?: () => unknown;
	/** Whether the records were read since the item arrived. Asked only when they refuse it. */
	recordsReadSinceArrival: () => boolean;
}

/**
 * `refuse` is final. The other two wait: the records aren't confirmed, or they refuse the item but
 * were read before it arrived, so the sender's can be newer.
 */
export type ReceivingDecision = "accept" | "refuse" | "records_unconfirmed" | "records_outdated";

export function decideReceive(
	rules: ProjectSpaceRules | null,
	arrival: Arrival,
): ReceivingDecision {
	if (!rules || !arrival.content) return "accept";
	const refusal = arrivalRefusal(rules, arrival.scopeId, arrivingProject(arrival));
	if (refusal === null) return "accept";
	if (refusal === "unconfirmed") return "records_unconfirmed";
	return arrival.recordsReadSinceArrival() ? "refuse" : "records_outdated";
}

function arrivingProject({ project, storedProject }: Arrival): unknown {
	if (typeof project === "string" && project.trim()) return project;
	return storedProject ? storedProject() : project;
}
