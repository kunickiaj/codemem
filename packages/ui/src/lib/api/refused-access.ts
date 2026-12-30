import { fetchJson } from "./internal";

export interface RefusedAccessReport {
	/** Null when there's nothing to say. */
	summary: string | null;
	items: {
		device: string;
		space: string;
		why: string;
		/** The Team or person that gives the access, and what else the command ends. */
		through?: string | null;
		command: string | null;
		/** Said instead of a command that can't be shown. */
		instead?: string | null;
	}[];
}

/** What the last check found. The server asks the coordinator nothing for this. */
export const loadRefusedAccess = (signal: AbortSignal) =>
	fetchJson<RefusedAccessReport>("/api/sync/devices/refused-access", { signal });
