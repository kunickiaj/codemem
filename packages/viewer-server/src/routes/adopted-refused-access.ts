import {
	type MemoryStore,
	readCodememConfigFile,
	readRefusedAccessReport,
	refusedAccessReasonText,
	refusedAccessSummary,
} from "@codemem/core";
import { Hono } from "hono";

/**
 * Access that this device refuses on purpose and that an adopted group's coordinator still allowed
 * at the last check. It reads what was stored and asks the coordinator nothing.
 */
export function adoptedRefusedAccessRoutes(
	getStore: () => MemoryStore,
	readConfig: typeof readCodememConfigFile = readCodememConfigFile,
) {
	return new Hono().get("/api/sync/devices/refused-access", (c) => {
		const { db, dbPath } = getStore();
		const report = readRefusedAccessReport({ db, dbPath, config: readConfig() });
		const entries = report.state === "checked" ? report.entries : [];
		c.header("Cache-Control", "no-store");
		return c.json({
			summary: refusedAccessSummary(report),
			items: entries.map((entry) => ({
				device: entry.deviceName,
				space: entry.spaceLabel,
				why: refusedAccessReasonText(entry.reason),
				through: entry.through ?? null,
				command: entry.command,
				instead: entry.instead,
			})),
		});
	});
}
