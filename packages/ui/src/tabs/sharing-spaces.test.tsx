import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../components/primitives/radix-dialog", () => ({ RadixDialog: () => null }));

import { SharingSpaces } from "./sharing-spaces";

const PLACEMENT = "/api/sync/space-placement";
const MANAGED = "/api/sync/space-access";
const MANAGED_SPACE = { groupId: "group", spaceId: "space-1", name: "Team code" };
const unavailable = () => new Response("{}", { status: 503 });
const spaces = (...labels: string[]) =>
	Response.json({
		spaces: labels.map((label, index) => ({
			id: `space-${index + 1}`,
			label,
			devices: [],
			projects: [],
		})),
		localLabel: "Only me",
		localProjects: [],
	});

let mount: HTMLDivElement;
let answers: Record<string, () => Response | Promise<Response>>;
let requests: string[];

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	requests = [];
	answers = {
		[PLACEMENT]: () => spaces("Team code"),
		[MANAGED]: () => Response.json({ spaces: [MANAGED_SPACE] }),
	};
	vi.stubGlobal("fetch", async (path: string) => {
		requests.push(path);
		return answers[path]();
	});
	mount = document.createElement("div");
	document.body.append(mount);
});

afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
const settle = () => act(async () => new Promise((done) => setTimeout(done, 0)));

async function refresh(refreshRevision: number) {
	act(() => render(<SharingSpaces refreshRevision={refreshRevision} />, mount));
	await settle();
}

const requestsTo = (path: string) => requests.filter((request) => request === path).length;

it("loads the Spaces on the next refresh after a failed read", async () => {
	answers[PLACEMENT] = unavailable;
	await refresh(1);
	expect(mount.textContent).toContain("Could not load Spaces.");

	answers[PLACEMENT] = () => spaces("Team code");
	await refresh(2);

	expect(mount.textContent).not.toContain("Could not load Spaces.");
	expect(mount.querySelector("h3")?.textContent).toBe("Team code");
});

it("shows what changed on a refresh after half a minute", async () => {
	await refresh(1);
	answers[PLACEMENT] = () => spaces("Team code", "Second Space");
	later(29);
	await refresh(2);
	expect(requestsTo(PLACEMENT)).toBe(1);

	later(1);
	await refresh(3);
	expect(mount.textContent).toContain("Second Space");
});

it("keeps the last Spaces and their access buttons while a read fails", async () => {
	await refresh(1);
	answers = { [PLACEMENT]: unavailable, [MANAGED]: unavailable };
	later(30);
	await refresh(2);
	expect(requestsTo(PLACEMENT)).toBe(2);
	expect(mount.querySelector("h3")?.textContent).toBe("Team code");
	expect(mount.textContent).toContain("Change access");
	expect(mount.textContent).not.toContain("Could not load Spaces.");
});

it("lets a slow read finish when the page refreshes", async () => {
	let finish: (response: Response) => void = () => {};
	answers[PLACEMENT] = () =>
		new Promise((resolve) => {
			finish = resolve;
		});
	await refresh(1);
	await refresh(2);
	expect(requestsTo(PLACEMENT)).toBe(1);

	finish(spaces("Team code"));
	await settle();
	expect(mount.querySelector("h3")?.textContent).toBe("Team code");
});

it("asks the coordinator for the changeable Spaces only until they have loaded", async () => {
	answers[MANAGED] = unavailable;
	await refresh(1);
	expect(mount.textContent).not.toContain("Change access");

	answers[MANAGED] = () => Response.json({ spaces: [MANAGED_SPACE] });
	await refresh(2);
	later(3600);
	await refresh(3);

	expect(mount.textContent).toContain("Change access");
	expect(requestsTo(MANAGED)).toBe(2);
});

it("shows that it is loading again after Retry", async () => {
	answers[PLACEMENT] = unavailable;
	await refresh(1);
	answers[PLACEMENT] = () => new Promise(() => {});
	act(() => mount.querySelector("button")?.click());
	expect(mount.textContent).toContain("Loading Spaces…");
});
