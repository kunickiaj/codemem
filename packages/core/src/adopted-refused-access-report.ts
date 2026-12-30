/**
 * The last check for refused devices that still have access, kept in a file beside the database.
 * Reading it asks nobody, so `status` and the Viewer never wait on the coordinator.
 *
 * Only the coordinator admin secret can list the members of a Space that this device isn't in. A
 * device's own signature reads just its own Spaces. The check therefore runs where sync has the
 * secret, from the config file or the environment, and asks the address that sync uses.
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
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import type { Database } from "./db.js";

/** How old the stored check may get before the service asks again. */
const CHECK_AGAIN_AFTER_MS = 15 * 60_000;
/** Beyond this age, no service with the secret keeps the stored check up to date. */
const KEPT_BY_SERVICE_MS = 2 * CHECK_AGAIN_AFTER_MS;

export type RefusedAccessReport =
	/** This device hasn't seen an adopted group of its coordinator. */
	| { readonly state: "no_adopted_group" }
	/** Nothing usable is stored, and there is no admin secret to check with. */
	| { readonly state: "no_admin_secret" }
	| { readonly state: "not_checked" }
	| ({ readonly state: "checked"; readonly checkedAt: string } & RefusedAccessCheck);

export interface RefusedAccessSource {
	readonly db: Database;
	readonly dbPath: string;
	/** The config file's values. The environment's come before them, as for sync. */
	readonly config: Record<string, unknown>;
	readonly now?: Date;
}

const storedPath = (dbPath: string) => `${resolve(dbPath)}.refused-access.json`;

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
	const { syncCoordinatorUrl: url, syncCoordinatorAdminSecret: secret } = readCoordinatorSyncConfig(
		source.config,
	);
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

/** A time ahead of the clock isn't trusted as recent. */
function isYoungerThan(limitMs: number, checkedAt: string, now: Date): boolean {
	const age = now.getTime() - Date.parse(checkedAt);
	return age >= 0 && age < limitMs;
}

/** Without the secret, only a running service that has it can have checked. */
function checkedByService(source: RefusedAccessSource): RefusedAccessReport {
	const known = readRefusedAccessReport(source);
	if (known.state !== "checked") return known;
	const isRecent = isYoungerThan(KEPT_BY_SERVICE_MS, known.checkedAt, source.now ?? new Date());
	return isRecent ? known : { state: "no_admin_secret" };
}

/** Asks the coordinator now and keeps the answer. Without the secret, it reads a recent answer. */
export async function checkAndKeepRefusedAccess(
	source: RefusedAccessSource,
): Promise<RefusedAccessReport> {
	const asked = readCoordinatorSyncConfig(source.config);
	const { syncCoordinatorUrl: url, syncCoordinatorAdminSecret: secret } = asked;
	if (!url || !secret) return checkedByService(source);
	const isAdopted = () => adoptedCoordinatorGroupIds(source.db, url).length > 0;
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
		const fresh =
			known.state === "checked" && isYoungerThan(CHECK_AGAIN_AFTER_MS, known.checkedAt, now);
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
		return "codemem hasn't checked yet whether removed or excluded devices still have access.";
	if (report.state !== "checked") return null;
	const { entries, uncheckedGroups } = report;
	const ago = checkedAgo(report.checkedAt, now);
	const said: string[] = [];
	if (entries.length > 0) {
		const places = entries.length === 1 ? "1 place" : `${entries.length} places`;
		said.push(
			`Devices still had access in ${places} after a removal or exclusion, when checked ${ago}.`,
		);
	}
	if (uncheckedGroups.length > 0)
		said.push(
			`Couldn't fully check ${ago} whether devices still have access after a removal or exclusion.`,
		);
	return said.length > 0 ? said.join(" ") : null;
}
