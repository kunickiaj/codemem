import { allowTypedAdminSecret, useAdminSecretConfig } from "@codemem/core";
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
