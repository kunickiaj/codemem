import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ReturningDevice } from "../lib/api/space-access";
import { ReturningDevices } from "./returning-devices";

const NOW = `11111111${"a".repeat(48)}22222222`;
const EARLIER = `33333333${"b".repeat(48)}44444444`;
/** Another key that starts and ends like the present one. */
const ALIKE = `11111111${"c".repeat(48)}22222222`;

const device = (changes: Partial<ReturningDevice> = {}): ReturningDevice => ({
	name: "Laptop",
	shortId: "id-laptop",
	person: null,
	endedAt: "then",
	reasons: [{ text: "a Team excluded it", team: null }],
	removal: null,
	teamRemovals: [],
	keyFingerprint: NOW,
	earlierKeyFingerprint: NOW,
	...changes,
});

let mount: HTMLDivElement;
beforeEach(() => {
	mount = document.createElement("div");
	document.body.append(mount);
});
afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
});

const show = (...devices: ReturningDevice[]) =>
	act(() => render(<ReturningDevices devices={devices} />, mount));
/** The lines that are read without opening anything. */
const lines = () => [...mount.querySelectorAll("p")].map(({ textContent }) => textContent);
const fullKeys = () => [...mount.querySelectorAll("details")];

describe("the key of a device that gets access again", () => {
	it("is short, with the whole key on demand", () => {
		show(device());

		expect(lines()).toContain("Key 11111111...22222222");
		expect(lines().join()).not.toContain(NOW);
		const [details] = fullKeys();
		expect(details?.open).toBe(false);
		expect(details?.textContent).toBe(`Full keyKey ${NOW}`);
	});

	it("says that it is new, and keeps both whole keys on demand", () => {
		show(device({ earlierKeyFingerprint: EARLIER }));

		expect(lines()).toContain("New key 11111111...22222222. Earlier key 33333333...44444444.");
		expect(fullKeys()[0]?.textContent).toBe(`Full keysNew key ${NOW}Earlier key ${EARLIER}`);
	});

	it("says when the earlier key isn't on record", () => {
		show(device({ earlierKeyFingerprint: null }));

		expect(lines()).toContain("Key 11111111...22222222. The key it had before isn't on record.");
	});

	it("is whole at once when a new key looks like the earlier one in short", () => {
		show(device({ earlierKeyFingerprint: ALIKE }));

		expect(lines()).toContain(`New key ${NOW}. Earlier key ${ALIKE}.`);
	});

	it("names the device in the control that shows its whole key", () => {
		show(device(), device({ name: "Phone", shortId: "id-phone", earlierKeyFingerprint: EARLIER }));

		const labels = [...mount.querySelectorAll("summary")].map((row) => row.ariaLabel);
		expect(labels).toEqual(["Full key: Laptop (id-laptop)", "Full keys: Phone (id-phone)"]);
	});
});
