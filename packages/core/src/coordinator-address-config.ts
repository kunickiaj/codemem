import { adminSecretRecordFor } from "./coordinator-admin-secret-binding.js";
import { coordinatorUrlRefusal } from "./coordinator-url-policy.js";
import { buildBaseUrl, normalizedCoordinatorId } from "./sync-url.js";

export const ADMIN_SECRET_REMOVED_MESSAGE =
	"The saved admin secret was removed because the coordinator address changed. To manage a coordinator from this device, add its admin secret to the config as sync_coordinator_admin_secret. If the coordinator only moved and keeps its secret, also remove sync_coordinator_admin_secret_bindings from the config.";

export const ADMIN_SECRET_VARIABLE_MESSAGE =
	"CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET is set. Codemem sends an admin secret only to the coordinator address it belongs to, so unset the variable unless the secret belongs to this coordinator. If the coordinator only moved, remove sync_coordinator_admin_secret_bindings from the config.";

/** The refusal code for an invitation while the variable is set and no address is saved. */
export const INVITE_ADMIN_SECRET_VARIABLE_SET = "invite_admin_secret_variable_set";

const isSecretVariableSet = () =>
	Boolean(process.env.CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET?.trim());

/**
 * Where a request to this address goes, or null when the address can't be used. Requests append
 * their path to the address as it is written, so a "?", "#" or backslash in it changes where they go.
 */
function requestTarget(address: unknown): string | null {
	if (typeof address !== "string" || normalizedCoordinatorId(address) === null) return null;
	return new URL(`${buildBaseUrl(address)}/v1`).href;
}

function isSameCoordinator(saved: unknown, next: string): boolean {
	const target = requestTarget(saved);
	return target !== null && target === requestTarget(next);
}

/**
 * Whether this address changes the coordinator that the admin secret in the environment is used
 * for. Codemem can't remove that secret, so the user has to know.
 */
export function secretVariableGetsNewAddress(
	config: Record<string, unknown>,
	address: string,
): boolean {
	if (!address || !isSecretVariableSet()) return false;
	return !isSameCoordinator(config.sync_coordinator_url, address);
}

/**
 * Refuses an invitation while the environment holds an admin secret and no address is saved that
 * codemem uses. The secret belongs to a coordinator that the user chose.
 */
export function assertInviteKeepsSecretVariable(config: Record<string, unknown>): void {
	const saved = config.sync_coordinator_url;
	const isUsed = typeof saved === "string" && coordinatorUrlRefusal(saved) === null;
	if (!isUsed && isSecretVariableSet()) throw new Error(INVITE_ADMIN_SECRET_VARIABLE_SET);
}

export const isSecretVariableRefusal = (error: unknown): boolean =>
	error instanceof Error && error.message === INVITE_ADMIN_SECRET_VARIABLE_SET;

/**
 * The config with this coordinator address. An admin secret belongs to one coordinator, so it
 * stays only while the address still names the same one. Write the returned config in one go, so
 * that the saved address and secret always belong together.
 */
export function withCoordinatorAddress(
	config: Record<string, unknown>,
	address: string,
	{ fromInvitation = false }: { fromInvitation?: boolean } = {},
): { config: Record<string, unknown>; adminSecretRemoved: boolean } {
	const unchanged = isSameCoordinator(config.sync_coordinator_url, address);
	const recorded = adminSecretRecordFor(config, address, { fromInvitation, unchanged });
	const next: Record<string, unknown> = { ...recorded, sync_coordinator_url: address };
	if (unchanged) {
		return { config: next, adminSecretRemoved: false };
	}
	const secret = String(config.sync_coordinator_admin_secret ?? "").trim();
	delete next.sync_coordinator_admin_secret;
	return { config: next, adminSecretRemoved: secret !== "" };
}
