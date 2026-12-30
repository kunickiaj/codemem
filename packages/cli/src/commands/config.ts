import {
	ADMIN_SECRET_REMOVED_MESSAGE,
	ADMIN_SECRET_VARIABLE_MESSAGE,
	assertCoordinatorUrlAccepted,
	type ConfigResolutionResult,
	getCodememConfigPath,
	getWorkspaceCodememConfigPath,
	mutateCodememConfigFile,
	resolveCodememConfigPath,
	secretVariableGetsNewAddress,
	withCoordinatorAddress,
} from "@codemem/core";
import { Command, Option } from "commander";
import { helpStyle } from "../help-style.js";
import {
	addConfigOption,
	addJsonOption,
	type ConfigOpts,
	type JsonOpts,
} from "../shared-options.js";

type WorkspaceConfigOptions = JsonOpts & {
	workspaceId?: string;
	syncEnabled?: boolean;
	syncHost?: string;
	syncPort?: string;
	syncIntervalS?: string;
	coordinatorUrl?: string;
	coordinatorGroup?: string;
};

type WorkspaceConfigResult = {
	workspace_id: string;
	config_path: string;
	updated_keys: string[];
	/** The settings this command wrote. The rest of the saved config isn't reported. */
	config: Record<string, unknown>;
	/** Present when the coordinator address changed and the config held an admin secret. */
	admin_secret_removed?: true;
	/** Present when the address changed and the admin secret variable is set here. */
	admin_secret_variable_set?: true;
};

function parseIntegerOption(value: string | undefined, flagName: string): number | undefined {
	if (value == null) return undefined;
	const trimmed = value.trim();
	if (!/^\d+$/.test(trimmed)) {
		throw new Error(`Invalid ${flagName}: ${value}`);
	}
	return Number.parseInt(trimmed, 10);
}

function buildWorkspaceConfigPatch(opts: WorkspaceConfigOptions): Record<string, unknown> {
	const patch: Record<string, unknown> = {};
	if (opts.syncEnabled === true) patch.sync_enabled = true;
	if (opts.syncEnabled === false) patch.sync_enabled = false;
	if (opts.syncHost?.trim()) patch.sync_host = opts.syncHost.trim();
	const syncPort = parseIntegerOption(opts.syncPort, "--sync-port");
	if (syncPort != null) patch.sync_port = syncPort;
	const syncInterval = parseIntegerOption(opts.syncIntervalS, "--sync-interval-s");
	if (syncInterval != null) patch.sync_interval_s = syncInterval;
	const coordinatorUrl = opts.coordinatorUrl?.trim();
	if (coordinatorUrl) {
		assertCoordinatorUrlAccepted(coordinatorUrl);
		patch.sync_coordinator_url = coordinatorUrl;
	}
	if (opts.coordinatorGroup?.trim()) patch.sync_coordinator_group = opts.coordinatorGroup.trim();
	return patch;
}

function mergeWorkspaceConfig(
	existingConfig: Record<string, unknown>,
	patch: Record<string, unknown>,
): Record<string, unknown> {
	return { ...existingConfig, ...patch };
}

function runWorkspaceConfigCommand(
	opts: WorkspaceConfigOptions & { enableSync?: boolean; disableSync?: boolean },
): WorkspaceConfigResult {
	if (opts.enableSync && opts.disableSync) {
		throw new Error("Use only one of --enable-sync or --disable-sync");
	}
	const workspaceId = opts.workspaceId;
	if (!workspaceId) {
		throw new Error("workspace-id is required");
	}
	const configPath = getWorkspaceCodememConfigPath(workspaceId);
	// Seeds new workspace config from legacy global config on first write,
	// so existing settings are inherited.
	const patch = buildWorkspaceConfigPatch({
		workspaceId,
		syncEnabled: opts.enableSync ? true : opts.disableSync ? false : undefined,
		syncHost: opts.syncHost,
		syncPort: opts.syncPort,
		syncIntervalS: opts.syncIntervalS,
		coordinatorUrl: opts.coordinatorUrl,
		coordinatorGroup: opts.coordinatorGroup,
		json: opts.json,
	});
	if (Object.keys(patch).length === 0) {
		throw new Error("Provide at least one config field to update");
	}
	let adminSecretRemoved = false;
	let secretVariableMoved = false;
	const result = mutateCodememConfigFile(
		(existingConfig) => {
			const address = patch.sync_coordinator_url;
			if (typeof address !== "string") return mergeWorkspaceConfig(existingConfig, patch);
			const addressed = withCoordinatorAddress(existingConfig, address);
			adminSecretRemoved = addressed.adminSecretRemoved;
			secretVariableMoved = secretVariableGetsNewAddress(existingConfig, address);
			return mergeWorkspaceConfig(addressed.config, patch);
		},
		configPath,
		{ fallbackReadPath: getCodememConfigPath() },
	);
	return {
		workspace_id: workspaceId,
		config_path: result.path,
		updated_keys: Object.keys(patch).sort(),
		config: patch,
		...(adminSecretRemoved ? { admin_secret_removed: true } : {}),
		...(secretVariableMoved ? { admin_secret_variable_set: true } : {}),
	};
}

export const configCommand = new Command("config")
	.configureHelp(helpStyle)
	.description("Manage configuration");

const workspaceCmd = new Command("workspace")
	.configureHelp(helpStyle)
	.description("Update workspace configuration")
	.argument("[workspace-id]", "workspace identifier")
	.option("--enable-sync", "enable sync for this workspace")
	.option("--disable-sync", "disable sync for this workspace")
	.option("--sync-host <host>", "sync listener host")
	.option("--sync-port <port>", "sync listener port")
	.option("--sync-interval-s <seconds>", "seconds between sync passes")
	.option("--coordinator-url <url>", "coordinator URL for discovery")
	.option("--coordinator-group <group>", "coordinator group ID");

// Hidden backwards-compat alias for --workspace-id <id>
workspaceCmd.addOption(
	new Option("--workspace-id <id>", "workspace identifier (use positional instead)").hideHelp(),
);

addJsonOption(workspaceCmd);

workspaceCmd.action(
	(
		workspaceIdArg: string | undefined,
		opts: WorkspaceConfigOptions & { enableSync?: boolean; disableSync?: boolean },
	) => {
		try {
			// Positional takes precedence over hidden flag alias
			const workspaceId = workspaceIdArg || opts.workspaceId;
			if (!workspaceId) {
				console.error("Error: missing required argument 'workspace-id'");
				process.exitCode = 2;
				return;
			}

			const result = runWorkspaceConfigCommand({ ...opts, workspaceId });

			if (opts.json) {
				console.log(JSON.stringify(result, null, 2));
				return;
			}

			console.log(`Updated workspace config: ${result.config_path}`);
			console.log(`Updated keys: ${result.updated_keys.join(", ")}`);
			if (result.admin_secret_removed) console.log(ADMIN_SECRET_REMOVED_MESSAGE);
			if (result.admin_secret_variable_set) console.log(ADMIN_SECRET_VARIABLE_MESSAGE);
		} catch (err) {
			if (opts.json) {
				console.log(
					JSON.stringify({
						error: "config_error",
						message: err instanceof Error ? err.message : String(err),
					}),
				);
			} else {
				console.error(err instanceof Error ? err.message : String(err));
			}
			process.exitCode = 1;
		}
	},
);

configCommand.addCommand(workspaceCmd);

// ---------------------------------------------------------------------------
// config where — show resolved config path with full traceability
// ---------------------------------------------------------------------------

type WhereOptions = ConfigOpts & JsonOpts;

function formatWhereHuman(result: ConfigResolutionResult): string {
	const lines: string[] = [];
	const allEntries = [result.resolved, ...result.fallbackChain];
	// Sort by original precedence order for display
	const sourceOrder: Record<string, number> = {
		"cli-flag": 0,
		"env-codemem-config": 1,
		"env-runtime-root": 2,
		"env-workspace-id": 3,
		"legacy-global": 4,
	};
	allEntries.sort((a, b) => (sourceOrder[a.source] ?? 99) - (sourceOrder[b.source] ?? 99));

	for (const entry of allEntries) {
		const isSelected = entry === result.resolved;
		const marker = isSelected ? ">>>" : "   ";
		const existsLabel = entry.exists ? "exists" : "missing";
		lines.push(`${marker} [${entry.source}] ${entry.path}`);
		lines.push(`       ${entry.reason} (${existsLabel})`);
	}
	return lines.join("\n");
}

const whereCmd = new Command("where")
	.configureHelp(helpStyle)
	.description("Show the configuration file path");

addConfigOption(whereCmd);
addJsonOption(whereCmd);

whereCmd.action((opts: WhereOptions) => {
	try {
		const result = resolveCodememConfigPath(opts.config, "read");
		if (opts.json) {
			console.log(JSON.stringify(result, null, 2));
		} else {
			console.log(formatWhereHuman(result));
		}
	} catch (err) {
		if (opts.json) {
			console.log(
				JSON.stringify({
					error: "config_error",
					message: err instanceof Error ? err.message : String(err),
				}),
			);
		} else {
			console.error(err instanceof Error ? err.message : String(err));
		}
		process.exitCode = 1;
	}
});

configCommand.addCommand(whereCmd);

export { buildWorkspaceConfigPatch, mergeWorkspaceConfig, runWorkspaceConfigCommand };
