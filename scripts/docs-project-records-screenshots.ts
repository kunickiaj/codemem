import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";

/**
 * Captures the Projects tab and the Spaces list in Sharing from a running `scripts/docs-viewer.ts`
 * fixture. The fixture has no coordinator and belongs to no Space, so the Project records, Split
 * Projects and Spaces responses are replaced with the fictional data below. Every other request
 * goes to the fixture.
 */

const requireFromUi = createRequire(new URL("../packages/ui/package.json", import.meta.url));
const { chromium } = requireFromUi("@playwright/test") as typeof import("@playwright/test");
type Browser = import("@playwright/test").Browser;
type Page = import("@playwright/test").Page;

const OUT_DIR = resolve(".tmp/docs-screenshots");

const PERSONAL = { scope_id: "space-personal", label: "Personal" };
const WORKSHOP = { scope_id: "space-workshop", label: "Workshop team" };
const GARDEN_REMOTE = "git.example.com/workshop/garden-api";

/** The admin's view of the records: `atlas-notes` is in Personal and `garden-api` has none. */
const PROJECT_RECORDS = {
	coordinator: true,
	admin: true,
	records: [
		{
			project_name: "atlas-notes",
			scope_id: PERSONAL.scope_id,
			approved_remotes: ["git.example.com/personal/atlas-notes"],
			revision: 2,
		},
	],
	scopes: [PERSONAL, WORKSHOP],
};

/**
 * The fixture's three `garden-api` memories sit in both Spaces, and an earlier move suggests
 * Workshop team. One memory's session recorded no Git remote.
 */
const SPLIT_REVIEW = {
	items: [
		{
			project_name: "garden-api",
			record_scope_id: null,
			spaces: [
				{ ...PERSONAL, memories: 2 },
				{ ...WORKSHOP, memories: 1 },
			],
			remotes: [
				{ remote: GARDEN_REMOTE, memories: 2 },
				{ remote: null, memories: 1 },
			],
			suggested_scope_id: WORKSHOP.scope_id,
			suggestion_source: "committed_move",
			resolve_remotes: [GARDEN_REMOTE],
			can_write_records: true,
		},
	],
};

const device = (id: string, name: string, thisDevice = false) => ({ id, name, thisDevice });
const project = (label: string, memoryCount: number) => ({ id: label, label, memoryCount });

const SPACES = {
	spaces: [
		{
			id: PERSONAL.scope_id,
			label: PERSONAL.label,
			devices: [device("laptop", "This device", true), device("studio", "Studio")],
			projects: [project("atlas-notes", 3), project("garden-api", 2), project("recipe-box", 19)],
		},
		{
			id: WORKSHOP.scope_id,
			label: WORKSHOP.label,
			devices: [
				device("laptop", "This device", true),
				device("workshop", "Workshop"),
				device("notebook", "Notebook"),
			],
			projects: [project("garden-api", 1), project("sensor-firmware", 211)],
		},
	],
	localLabel: "This device only",
	localProjects: [project("scratchpad", 12), project("trip-planner", 4)],
};

interface View {
	hash: string;
	ready: string;
	/** The element scrolled into view before the capture, and its edge aligned with the viewport. */
	focus: { selector: string; block: "start" | "end" };
	files: { dark: string; light: string };
}

const VIEWS: View[] = [
	{
		hash: "projects",
		ready: ".project-split-review",
		// The page's end, so Split Projects and every row's Space show above the Projects card's edge.
		focus: { selector: "body", block: "end" },
		files: { dark: "docs-projects-dark.png", light: "docs-projects.png" },
	},
	{
		hash: "sharing",
		ready: ".spaces-panel article",
		focus: { selector: ".spaces-panel", block: "start" },
		files: { dark: "docs-sharing-spaces-dark.png", light: "docs-sharing-spaces.png" },
	},
];

const THEMES = ["dark", "light"] as const;

function fixtureUrl(): string {
	const url = process.argv[2];
	if (!url || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(url)) {
		throw new Error("Pass the loopback URL that scripts/docs-viewer.ts printed.");
	}
	return url;
}

async function routeFixtureData(page: Page): Promise<void> {
	await page.route("**/api/sync/space-placement*", (route) => route.fulfill({ json: SPACES }));
	await page.route("**/api/sync/project-records/v1", (route) =>
		route.fulfill({ json: PROJECT_RECORDS }),
	);
	await page.route("**/api/sync/project-records/v1/review", (route) =>
		route.fulfill({ json: SPLIT_REVIEW }),
	);
}

async function capture(browser: Browser, url: string, view: View): Promise<void> {
	for (const theme of THEMES) {
		const page = await browser.newPage({
			viewport: { width: 1440, height: 1050 },
			colorScheme: theme,
		});
		await routeFixtureData(page);
		await page.goto(`${url}/#${view.hash}`);
		await page.waitForSelector(view.ready, { timeout: 30_000 });
		await page.addStyleTag({ content: "#metaLine { visibility: hidden !important; }" });
		// Scroll after the tab settles, because a late render moves the target.
		await page.waitForTimeout(600);
		await page
			.locator(view.focus.selector)
			.evaluate((element, block) => element.scrollIntoView({ block }), view.focus.block);
		await page.waitForTimeout(300);
		const path = resolve(OUT_DIR, view.files[theme]);
		await page.screenshot({ path });
		await page.close();
		console.log(path);
	}
}

async function main(): Promise<void> {
	const url = fixtureUrl();
	await mkdir(OUT_DIR, { recursive: true });
	const browser = await chromium.launch();
	try {
		for (const view of VIEWS) await capture(browser, url, view);
	} finally {
		await browser.close();
	}
}

await main();
