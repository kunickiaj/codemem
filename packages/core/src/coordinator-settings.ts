/**
 * Whether this device's settings name a coordinator that sync can use. Settings that can't be read
 * never count as "none": the coordinator may still be there, so nothing is decided from them.
 */
import { statSync } from "node:fs";
import {
	type CoordinatorSyncConfig,
	coordinatorEnabled,
	readCoordinatorSyncConfig,
} from "./coordinator-sync-config.js";
import { getCodememConfigPath, readCodememConfigFileForMutation } from "./observer-config.js";

export type CoordinatorGap =
	/** The settings were read and name no coordinator. */
	| "none"
	/** The URL or the group is missing, or the URL is refused. */
	| "incomplete"
	/** The settings file exists and can't be read, or it changed while it was read. */
	| "unreadable";

/** The settings file's content, empty when there is none, or null when it can't be read. */
function settingsFile(path: string): Record<string, unknown> | null {
	try {
		statSync(path);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : null;
	}
	const read = readCodememConfigFileForMutation(path);
	if (read.status === "valid") return read.data;
	return read.status === "missing" || (read.status === "invalid" && read.reason === "empty")
		? {}
		: null;
}

/**
 * Why no coordinator can be used, or null when one can. The environment can supply it, but a file
 * that can't be read may also exclude Projects from sync, so it counts even then.
 */
export function coordinatorGap(
	config: CoordinatorSyncConfig,
	settingsPath: string = getCodememConfigPath(),
): CoordinatorGap | null {
	const file = settingsFile(settingsPath);
	if (!file) return "unreadable";
	if (coordinatorEnabled(config)) return null;
	const current = readCoordinatorSyncConfig(file);
	// The file changed after `config` was read from it, so nothing is decided from either.
	if (coordinatorEnabled(current)) return "unreadable";
	const named =
		current.syncCoordinatorUrl ||
		current.syncCoordinatorUrlRefusal ||
		current.syncCoordinatorGroups.length > 0;
	return named ? "incomplete" : "none";
}
