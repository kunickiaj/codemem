import {
	normalizeCoordinatorAccountLinkOrigin,
	noteConfigAdminSecret,
	type readCodememConfigFile,
	readCoordinatorSyncConfig,
} from "@codemem/core";

/**
 * The coordinator an admin command talks to, with the address and admin secret looked up as the
 * other admin commands do: from the environment or else the config. Core sends the secret only to
 * the address recorded for it. `problem` says what is missing, and never quotes the secret.
 */
export function adminCoordinatorTarget(
	config: ReturnType<typeof readCodememConfigFile>,
): { remoteUrl: string; adminSecret: string } | { problem: string } {
	// The file may be rewritten before the request, and the secret read here must stay checked.
	noteConfigAdminSecret(config);
	const { syncCoordinatorUrl, syncCoordinatorAdminSecret: adminSecret } =
		readCoordinatorSyncConfig(config);
	const remoteUrl = normalizeCoordinatorAccountLinkOrigin(syncCoordinatorUrl);
	if (!remoteUrl)
		return { problem: "Set sync_coordinator_url in the codemem config to your coordinator." };
	if (!adminSecret)
		return {
			problem:
				"No coordinator admin secret. Set CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET, or sync_coordinator_admin_secret in the codemem config.",
		};
	// A request header can't carry these, and the error from trying quotes the secret.
	if (/[\r\n\0]/u.test(adminSecret))
		return { problem: "The coordinator admin secret has a line break or a null character." };
	return { remoteUrl, adminSecret };
}
