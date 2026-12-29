/**
 * The last check for refused devices that still have access, kept in a file beside the database.
 * Reading it asks nobody, so `status` and the Viewer never wait on the coordinator.
 *
 * Only the coordinator admin secret can list the members of a Space that this device isn't in. A
 * device's own signature reads just its own Spaces. The check therefore runs where the secret is
 * saved in the config file, and takes it from nowhere else.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	checkAdoptedRefusedAccess,
	type RefusedAccess,
	type RefusedAccessCheck,
} from "./adopted-refused-access.js";
import { adoptedCoordinatorGroupIds } from "./coordinator-adopted-groups.js";
import { coordinatorGroupsIn } from "./coordinator-sync-config.js";
import { coordinatorUrlRefusal } from "./coordinator-url-policy.js";
import type { Database } from "./db.js";

/** How old the stored check may get before the service asks again. */
const CHECK_AGAIN_AFTER_MS = 15 * 60_000;

export type RefusedAccessReport =
	/** This device hasn't seen an adopted group of its coordinator. */
	| { readonly state: "no_adopted_group" }
	/** Nothing is stored, and the config file has no admin secret to check with. */
	| { readonly state: "no_admin_secret" }
	| { readonly state: "not_checked" }
	| ({ readonly state: "checked"; readonly checkedAt: string } & RefusedAccessCheck);

export interface RefusedAccessSource {
	readonly db: Database;
	readonly dbPath: string;
	/** The config file's own values, without the environment's. */
	readonly config: Record<string, unknown>;
	readonly now?: Date;
}

const storedPath = (dbPath: string) => `${resolve(dbPath)}.refused-access.json`;

/** The address and the secret both come from the file, so the secret only goes where it names. */
function target(config: Record<string, unknown>) {
	const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
	const url = text(config.sync_coordinator_url);
	return {
		syncCoordinatorUrl: url && !coordinatorUrlRefusal(url) ? url : "",
		syncCoordinatorAdminSecret: text(config.sync_coordinator_admin_secret),
		syncCoordinatorGroups: coordinatorGroupsIn(config),
	};
}

interface Stored extends RefusedAccessCheck {
	readonly coordinatorUrl: string;
	readonly checkedAt: string;
}

/** Null when nothing usable is stored for this coordinator. */
function readStored(dbPath: string, coordinatorUrl: string): Stored | null {
	try {
		const stored = JSON.parse(readFileSync(storedPath(dbPath), "utf8")) as Partial<Stored>;
		const { checkedAt, entries, uncheckedGroups } = stored;
		if (stored.coordinatorUrl !== coordinatorUrl || typeof checkedAt !== "string") return null;
		if (!Number.isFinite(Date.parse(checkedAt))) return null;
		if (!Array.isArray(entries) || !Array.isArray(uncheckedGroups)) return null;
		return {
			coordinatorUrl,
			checkedAt,
			entries: entries as RefusedAccess[],
			uncheckedGroups,
		};
	} catch {
		return null;
	}
}

function store(dbPath: string, stored: Stored): void {
	const path = storedPath(dbPath);
	// A check that started later and finished first stays.
	const kept = readStored(dbPath, stored.coordinatorUrl);
	const newer = kept && kept.checkedAt > stored.checkedAt;
	if (newer && kept.checkedAt <= new Date().toISOString()) return;
	const partial = `${path}.${randomUUID()}.tmp`;
	writeFileSync(partial, JSON.stringify(stored), { mode: 0o600, flag: "wx" });
	renameSync(partial, path);
}

/** What the last check found. It asks nobody. */
export function readRefusedAccessReport(source: RefusedAccessSource): RefusedAccessReport {
	const { syncCoordinatorUrl: url, syncCoordinatorAdminSecret: secret } = target(source.config);
	if (!url) return { state: "no_adopted_group" };
	const stored = readStored(source.dbPath, url);
	// A group whose state couldn't be read may be adopted, so the check says that it's incomplete.
	const mayBeAdopted = secret !== "" && stored !== null && stored.uncheckedGroups.length > 0;
	if (!mayBeAdopted && adoptedCoordinatorGroupIds(source.db, url).length === 0)
		return { state: "no_adopted_group" };
	if (stored) {
		const { checkedAt, entries, uncheckedGroups } = stored;
		return { state: "checked", checkedAt, entries, uncheckedGroups };
	}
	return { state: secret ? "not_checked" : "no_admin_secret" };
}

/** Asks the coordinator now and keeps the answer. */
export async function checkAndKeepRefusedAccess(
	source: RefusedAccessSource,
): Promise<RefusedAccessReport> {
	const asked = target(source.config);
	const { syncCoordinatorUrl: url, syncCoordinatorAdminSecret: secret } = asked;
	const isAdopted = () => adoptedCoordinatorGroupIds(source.db, url).length > 0;
	if (!url || (!secret && !isAdopted())) return { state: "no_adopted_group" };
	if (!secret) return { state: "no_admin_secret" };
	// The time the question was asked, not the time the answer came.
	const checkedAt = (source.now ?? new Date()).toISOString();
	const check = await checkAdoptedRefusedAccess(source.db, asked);
	try {
		store(source.dbPath, { coordinatorUrl: url, checkedAt, ...check });
	} catch {
		// The answer is still good when it can't be kept.
	}
	if (check.uncheckedGroups.length === 0 && !isAdopted()) return { state: "no_adopted_group" };
	return { state: "checked", checkedAt, ...check };
}

/**
 * The service's turn: asks when the stored check is missing or old, and on every turn after it
 * read that no group is adopted, so that an adoption is seen soon. It never throws.
 */
export async function refreshRefusedAccess(source: RefusedAccessSource): Promise<void> {
	try {
		const known = readRefusedAccessReport(source);
		const now = source.now ?? new Date();
		const age = known.state === "checked" ? now.getTime() - Date.parse(known.checkedAt) : -1;
		// A time ahead of the clock isn't trusted as recent.
		const fresh = age >= 0 && age < CHECK_AGAIN_AFTER_MS;
		if (!fresh) await checkAndKeepRefusedAccess(source);
	} catch {
		// Maintenance goes on. The next turn tries again.
	}
}

function checkedAgo(checkedAt: string, now: Date): string {
	const minutes = Math.floor((now.getTime() - Date.parse(checkedAt)) / 60_000);
	if (!(minutes >= 1)) return "just now";
	if (minutes < 60) return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
	return `${Math.floor(hours / 24)} days ago`;
}

/** The count and its age, as status and the Viewer say it. Null when there's nothing to say. */
export function refusedAccessSummary(
	report: RefusedAccessReport,
	now: Date = new Date(),
): string | null {
	if (report.state === "not_checked")
		return "Whether devices in a group whose access the coordinator manages still have access after a removal or exclusion hasn't been checked yet.";
	if (report.state !== "checked") return null;
	const { entries, uncheckedGroups } = report;
	const ago = checkedAgo(report.checkedAt, now);
	const said: string[] = [];
	if (entries.length > 0) {
		const places = entries.length === 1 ? "1 place" : `${entries.length} places`;
		said.push(
			`Devices still had access in ${places} in a group whose access the coordinator manages, after a removal or exclusion, when checked ${ago}.`,
		);
	}
	if (uncheckedGroups.length > 0)
		said.push(
			`Couldn't fully check ${ago} whether devices still have access after a removal or exclusion.`,
		);
	return said.length > 0 ? said.join(" ") : null;
}
