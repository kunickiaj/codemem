import { describe, expect, it, vi } from "vitest";
import { invitationDestination } from "./person-invitation-address.js";
import { parsePersonInvitationLink } from "./person-invitation-link.js";

const PUBLIC = "93.184.216.34";
const may = async (
	origin: string,
	addresses: string[] = [PUBLIC],
	usedCoordinator: string | null = null,
) => {
	const { kind } = await invitationDestination(origin, {
		usedCoordinator,
		lookup: async () => addresses,
	});
	return kind !== "refused";
};

describe("the address in an invitation link", () => {
	it("may be a public https address", async () => {
		expect(await may("https://coordinator.example.test")).toBe(true);
		expect(await may("https://coordinator.example.test", [PUBLIC, "2606:4700::1111"])).toBe(true);
		expect(await may(`https://${PUBLIC}`)).toBe(true);
		expect(await may("https://[2606:4700::1111]")).toBe(true);
	});

	it.each([
		"127.0.0.1",
		"10.1.2.3",
		"172.16.0.1",
		"192.168.1.1",
		"169.254.169.254",
		"100.100.1.1",
		"0.0.0.0",
		"[::1]",
		"[fe80::1]",
		"[fd00::1]",
		"[::ffff:10.0.0.1]",
		"[2002:a00:1::1]",
	])("may not be %s, written out or as what a name stands for", async (host) => {
		expect(await may(`https://${host}`)).toBe(false);
		expect(await may("https://name.example.test", [host.replace(/[[\]]/gu, "")])).toBe(false);
		expect(await may("https://name.example.test", [PUBLIC, host.replace(/[[\]]/gu, "")])).toBe(
			false,
		);
	});

	it("must use https, and its name must stand for something", async () => {
		expect(await may("http://coordinator.example.test")).toBe(false);
		expect(await may("https://coordinator.example.test", [])).toBe(false);
		await expect(
			invitationDestination("https://coordinator.example.test", {
				usedCoordinator: null,
				lookup: () => Promise.reject(new Error("not found")),
			}),
		).rejects.toThrow();
	});

	it("may be private when it is the coordinator that this device uses", async () => {
		const lookup = vi.fn(async () => ["10.0.0.1"]);
		const used = (usedCoordinator: string) =>
			invitationDestination("https://team.internal.test", { usedCoordinator, lookup });
		expect(await used("https://team.internal.test/")).toEqual({ kind: "used" });
		expect(lookup).not.toHaveBeenCalled();
		expect(await used("https://other.internal.test")).toEqual({ kind: "refused" });
		expect(await used("not an address")).toEqual({ kind: "refused" });
		expect(await may("http://127.0.0.1:8787", [], "http://127.0.0.1:8787")).toBe(true);
	});
});

describe("reading an invitation link", () => {
	const TOKEN = "a".repeat(43);
	const LINK = `https://coordinator.example.test/person-invitations/v1#${TOKEN}`;

	it("finds the coordinator and the token", () => {
		const link = { origin: "https://coordinator.example.test", token: TOKEN };
		expect(parsePersonInvitationLink(LINK)).toEqual(link);
		expect(parsePersonInvitationLink(` ${LINK}\n`)).toEqual(link);
	});

	it.each([
		["nothing", undefined],
		["an older invitation", "eyJ2IjoxfQ"],
		["another path", LINK.replace("/v1", "/v2")],
		["a query", LINK.replace("#", "?a=b#")],
		["a short token", LINK.slice(0, -1)],
		["no token", LINK.split("#")[0]],
		["a user name", LINK.replace("https://", "https://someone@")],
		["plain http", LINK.replace("https://", "http://")],
		["another scheme", LINK.replace("https://", "ftp://")],
		["too much text", `${LINK}${"a".repeat(2048)}`],
	])("finds no link in %s", (_name, value) => {
		expect(parsePersonInvitationLink(value)).toBeNull();
	});
});
