import type { AccountView } from "../lib/api/account";

/** Text from a profile or a label, unless it is too long or carries control characters. */
export function safeProfileText(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > 512 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value))
		return undefined;
	return value;
}

/** A device with no user name is named after its default Identity, which isn't a person's name. */
function identityName(local: NonNullable<AccountView["local"]>): string {
	const label = safeProfileText(local.identityLabel);
	if (!label || label === local.identityId || label.startsWith("local:")) return local.identityId;
	return `${label} (${local.identityId})`;
}

/** What the card says after a sign-in succeeds, from the status loaded afterwards. */
export function signedInNotice(view: AccountView | null): string {
	const identity = view?.local ? ` This device’s Identity is ${identityName(view.local)}.` : "";
	return `Sign-in worked.${identity} An admin may still have to include this device in a Team.`;
}
