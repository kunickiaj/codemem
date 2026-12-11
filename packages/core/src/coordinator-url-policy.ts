import { BlockList, isIP } from "node:net";

/**
 * Which coordinator URLs a device will use. A coordinator URL carries the admin
 * secret and invitation tokens, and a device takes peer keys from its answers, so
 * it must be HTTPS. Plain HTTP is accepted for a coordinator on this machine, and
 * for any host only when the person running the device set
 * CODEMEM_ALLOW_INSECURE_COORDINATOR_HTTP. That switch is an environment variable
 * and never a config key, so nothing that writes config, such as the viewer or an
 * invitation, can turn it on.
 */
export const INSECURE_COORDINATOR_HTTP_ENV = "CODEMEM_ALLOW_INSECURE_COORDINATOR_HTTP";

export type CoordinatorUrlRefusal =
	/** No `https://` or `http://` in front. It is never guessed. */
	| "coordinator_url_scheme_required"
	/** Plain HTTP to a host that is not this machine, without the switch. */
	| "coordinator_url_https_required"
	/** Not a URL, another scheme, or a URL that carries a user name or password. */
	| "coordinator_url_invalid";

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

function isLoopbackHostname(hostname: string): boolean {
	const host = hostname.startsWith("[") ? hostname.slice(1, -1) : hostname;
	if (host.toLowerCase() === "localhost") return true;
	const family = isIP(host);
	if (family === 4) return LOOPBACK.check(host, "ipv4");
	if (family === 6) return LOOPBACK.check(host, "ipv6");
	return false;
}

/** True when this process was started with the switch that allows plain HTTP. */
export function insecureCoordinatorHttpAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = (env[INSECURE_COORDINATOR_HTTP_ENV] ?? "").trim().toLowerCase();
	return value === "1" || value === "true";
}

/** Why a device will not use `value` as its coordinator URL, or null when it will. */
export function coordinatorUrlRefusal(
	value: string,
	options: { allowInsecureHttp?: boolean } = {},
): CoordinatorUrlRefusal | null {
	const trimmed = value.trim();
	if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return "coordinator_url_scheme_required";
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		return "coordinator_url_invalid";
	}
	if (url.username || url.password || !url.hostname) return "coordinator_url_invalid";
	if (url.protocol === "https:") return null;
	if (url.protocol !== "http:") return "coordinator_url_invalid";
	if (isLoopbackHostname(url.hostname)) return null;
	const allowInsecureHttp = options.allowInsecureHttp ?? insecureCoordinatorHttpAllowed();
	return allowInsecureHttp ? null : "coordinator_url_https_required";
}

/** What to tell the person who configured a refused coordinator URL. */
export function describeCoordinatorUrlRefusal(refusal: CoordinatorUrlRefusal): string {
	if (refusal === "coordinator_url_scheme_required")
		return "The coordinator URL must start with https://.";
	if (refusal === "coordinator_url_https_required")
		return `The coordinator URL must use https://. Plain http:// is accepted only for a coordinator on this machine, or when ${INSECURE_COORDINATOR_HTTP_ENV}=1 is set for this device.`;
	return "The coordinator URL must be an https:// address without a user name or password.";
}

/** A coordinator URL the device refuses, as an error whose message a caller can show. */
export class CoordinatorUrlRefusedError extends Error {
	readonly refusal: CoordinatorUrlRefusal;

	// No parameter property: the semantic worker loads this file with Node's type
	// stripping, which does not support them.
	constructor(refusal: CoordinatorUrlRefusal) {
		super(describeCoordinatorUrlRefusal(refusal));
		this.name = "CoordinatorUrlRefusedError";
		this.refusal = refusal;
	}
}

/** Throws CoordinatorUrlRefusedError when this device will not use `value` as a coordinator URL. */
export function assertCoordinatorUrlAccepted(value: string): void {
	const refusal = coordinatorUrlRefusal(value);
	if (refusal) throw new CoordinatorUrlRefusedError(refusal);
}

/** The refusal code for an invitation whose coordinator address this device will not use. */
export const INVITE_COORDINATOR_URL_REFUSED = "invite_coordinator_url_refused";
