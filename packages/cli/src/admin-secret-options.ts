import { allowTypedAdminSecret, noteConfigAdminSecret, useAdminSecretConfig } from "@codemem/core";
import type { Command } from "commander";

/**
 * Tells core about this command's `--config` and `--admin-secret` before it runs, so that the
 * address rule for the admin secret reads the config in use and leaves a typed secret alone.
 */
export function useAdminSecretOptions(program: Command): void {
	program.hook("preAction", (_program, command) => {
		const { config, adminSecret } = command.optsWithGlobals<{
			config?: string;
			adminSecret?: string;
		}>();
		if (config) useAdminSecretConfig(config);
		if (adminSecret) allowTypedAdminSecret(adminSecret);
	});
}

/**
 * Holds the secret of a config that was just read to its address, also when another process
 * changes the config before the secret is used.
 */
export function keepSecretChecked(config: Record<string, unknown>): Record<string, unknown> {
	noteConfigAdminSecret(config);
	return config;
}
