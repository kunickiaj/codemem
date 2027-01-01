/**
 * Whether this device may send anything to the address in an invitation link. Anyone can write such
 * a link, so it must not make codemem call a service on this computer or its network. The one
 * exception is the coordinator that the person already uses.
 */
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

const PRIVATE = new BlockList();
for (const [network, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["224.0.0.0", 3],
] as const)
	PRIVATE.addSubnet(network, prefix, "ipv4");

const PUBLIC_IPV6 = new BlockList();
PUBLIC_IPV6.addSubnet("2000::", 3, "ipv6");
/** Each carries an IPv4 address, which can be a private one. */
const TRANSLATED_IPV6 = new BlockList();
TRANSLATED_IPV6.addSubnet("2001::", 32, "ipv6");
TRANSLATED_IPV6.addSubnet("2002::", 16, "ipv6");

function isPublicAddress(address: string): boolean {
	const family = isIP(address);
	if (family === 4) return !PRIVATE.check(address, "ipv4");
	if (family !== 6) return false;
	return PUBLIC_IPV6.check(address, "ipv6") && !TRANSLATED_IPV6.check(address, "ipv6");
}

/** Every address of a host name. */
export type HostLookup = (hostname: string) => Promise<readonly string[]>;

const systemLookup: HostLookup = async (hostname) =>
	(await lookup(hostname, { all: true })).map(({ address }) => address);

export interface InvitationAddressOptions {
	/** The coordinator in this device's settings, or null without one. */
	readonly usedCoordinator: string | null;
	readonly lookup?: HostLookup;
}

function originOf(value: string | null): string | null {
	try {
		return value ? new URL(value).origin : null;
	} catch {
		return null;
	}
}

export type InvitationDestination =
	| { readonly kind: "refused" }
	/** The coordinator in this device's settings, wherever its name leads. */
	| { readonly kind: "used" }
	/** Only these addresses were checked, so a request must not look the name up again. */
	| { readonly kind: "checked"; readonly addresses: readonly string[] };

/** Throws when the host name can't be looked up. */
export async function invitationDestination(
	origin: string,
	{ usedCoordinator, lookup: addressesOf = systemLookup }: InvitationAddressOptions,
): Promise<InvitationDestination> {
	if (origin === originOf(usedCoordinator)) return { kind: "used" };
	const { protocol, hostname } = new URL(origin);
	if (protocol !== "https:") return { kind: "refused" };
	const host = hostname.replace(/^\[|\]$/gu, "");
	const addresses = isIP(host) ? [host] : await addressesOf(host);
	if (addresses.length === 0 || !addresses.every(isPublicAddress)) return { kind: "refused" };
	return { kind: "checked", addresses };
}
