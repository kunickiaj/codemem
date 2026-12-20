import {readFileSync} from "node:fs";
import { resolve } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import preact from "@preact/preset-vite";
import { build } from "vite";
import { uiAliases } from "../../ui-aliases.js";

let script: string;
test.beforeAll(async () => {
	const root = resolve(import.meta.dirname, "../..");
	const bundle = await build({
		configFile: false,
		root,
		logLevel: "error",
		resolve: { alias: uiAliases },
		plugins: [preact()],
		build: {
			write: false,
			lib: { entry: resolve(root, "src/tabs/learning.tsx"), name: "Learning", formats: ["iife"] },
		},
	});
	const output = Array.isArray(bundle) ? bundle[0] : bundle;
	if (!output || !("output" in output)) throw new Error("Unexpected browser bundle");
	script = output.output
		.filter((chunk) => chunk.type === "chunk")
		.map((chunk) => chunk.code)
		.join("\n");
});

function preferences(phase: "initial" | "recovered") {
	return {
		ownerBinding: (phase === "initial" ? "a" : "b").repeat(64),
		noticeOwner: "c".repeat(64),
		enabledChannels: [],
		adaptive: {
			enabled: phase === "initial",
			binding: (phase === "initial" ? "e" : "d").repeat(64),
		},
	};
}

async function openLearning(page: Page, status: number, recovery: Promise<void>) {
	let failed = false;
	await page.route("**/*", async (route) => {
		const url = new URL(route.request().url());
		if (url.origin !== "https://viewer.test") return route.abort();
		switch (url.pathname) {
			case "/":
				return route.fulfill({ contentType: "text/html", body: "<main></main>" });
			case "/api/account/session":
				return route.fulfill({ json: { csrfToken: "test-csrf" } });
			case "/api/sync/projects":
				return route.fulfill({ json: { projects: [], has_more: false } });
			case "/api/account/learning":
				if (route.request().postDataJSON().operation.kind === "setAdaptive") {
					failed = true;
					return route.fulfill({ status, json: {} });
				}
				if (failed) await recovery;
				return route.fulfill({ json: preferences(failed ? "recovered" : "initial") });
			default:
				return route.abort();
		}
	});
	await page.goto("https://viewer.test/");
	await page.addScriptTag({ content: script });
	await page.evaluate("Learning.createLearningTab(document.querySelector('main')).refresh()");
}

test("slow settings and projects share one loading announcement and recover independently", async ({page}) => {
	const settings = Promise.withResolvers<void>();
	const projects = Promise.withResolvers<void>();
	await page.route("https://viewer.test/**", async route => {
		const path = new URL(route.request().url()).pathname;
		if (path === "/") return route.fulfill({contentType:"text/html",body:"<main></main>"});
		if (path === "/api/account/session") return route.fulfill({json:{csrfToken:"test-csrf"}});
		if (path === "/api/sync/projects") {
			await projects.promise;
			return route.fulfill({json:{projects:[],has_more:false}});
		}
		if(path !== "/api/account/learning") return route.abort();
		await settings.promise;
		return route.fulfill({json:preferences("initial")});
	});
	await page.goto("https://viewer.test/");
	await page.addScriptTag({content:script});
	await page.evaluate("void Learning.createLearningTab(document.querySelector('main')).refresh()");
	const refresh = page.getByRole("button", {name:"Refresh Learning"});
	await expect(page.locator(".learning-placeholder-row")).toHaveCount(5);
	await expect(page.getByRole("status").filter({hasText:/Loading/})).toHaveCount(1);
	await expect(page.getByRole("checkbox")).toHaveCount(0);
	await expect(refresh).toBeDisabled();
	settings.resolve();
	await expect(page.getByRole("switch")).toBeEnabled();
	await expect(page.locator(".learning-placeholder-row")).toHaveCount(1);
	projects.resolve();
	await expect(refresh).toBeEnabled();
	await expect(page.locator(".learning-placeholder-row")).toHaveCount(0);
	await expect(page.getByText("No projects are available.")).toBeVisible();
});

test("project search commits only an existing selection and supports keyboard navigation", async ({page}) => {
	await openLearning(page, 409, Promise.resolve());
	const repositories = ["/first/demo/.git", "/second/demo/.git", "/other/.git"];
	const opened: string[] = [];
	await page.route("**/api/sync/projects?*", route => route.fulfill({json:{
		projects: repositories.map(repository_identity => ({repository_identity, display_project:"demo"})),
		has_more:false,
	}}));
	await page.route("**/api/account/learning", route => {
		const {operation, repositoryIdentity} = route.request().postDataJSON();
		if (operation.kind === "preferences") return route.fulfill({json:preferences("initial")});
		if (operation.kind === "projectActivity") return route.fulfill({json:{active:repositories.slice(0,2)}});
		if (operation.kind === "list") opened.push(repositoryIdentity);
		return route.fulfill({json:{items:[], next:null}});
	});
	await page.getByRole("button", {name:"Refresh Learning"}).click();
	const search = page.getByRole("combobox",{name:"Search projects"});
	await search.click();
	await expect(page.getByRole("option")).toHaveCount(2);
	await search.fill("unknown");
	await search.press("Enter");
	await expect(page.getByText("No matching projects.")).toBeVisible();
	await search.fill("second");
	await expect(page.getByRole("option")).toHaveCount(1);
	await search.press("Escape");
	await expect(page.getByRole("option")).toHaveCount(0);
	expect(opened).toEqual([]);
	await search.press("ArrowDown");
	await search.press("Enter");
	await expect(page.getByText(/Lessons for demo/)).toBeVisible();
	await expect.poll(() => opened).toEqual([repositories[1]]);
	await page.getByLabel("Show all projects").check();
	await search.click();
	await page.getByRole("option", {name:/other/}).click();
	await expect.poll(() => opened).toEqual([repositories[1], repositories[2]]);
});

test("feedback actions fit narrow and wide Learning views",async({page})=>{
	await openLearning(page,409,Promise.resolve());
	await page.route("**/api/account/learning",route=>route.fulfill({json:{
		enabled:true,binding:"a".repeat(64),next:null,
		attempts:[{anchor:crypto.randomUUID(),token:"b".repeat(64),active:true,
			startedAt:"2026-12-19T10:00:00Z",ratings:[{rating:"incorrect_replacement",target:crypto.randomUUID()}]}],
	}}));
	const root=resolve(import.meta.dirname,"../../static");
	for(const name of ["tokens.css","themes.css","controls.css"])await page.addStyleTag({path:resolve(root,name)});
	const html=readFileSync(resolve(root,"index.html"),"utf8");
	await page.addStyleTag({content:html.slice(html.indexOf("<style>")+7,html.lastIndexOf("</style>"))});
	const section=page.locator(".training-history");
	await section.getByRole("button",{name:"Manage training and feedback"}).click();
	for(const width of [320,1100]){
		await page.setViewportSize({width,height:740});
		await expect(section.getByText("Incorrect replacement",{exact:false})).toBeVisible();
		await section.getByRole("button",{name:"Delete feedback"}).click();
		await expect(section.getByRole("button",{name:"Confirm deletion"})).toBeVisible();
		expect(await section.evaluate(el=>el.scrollWidth<=el.clientWidth&&el.getBoundingClientRect().right<=innerWidth)).toBe(true);
		await section.getByRole("button",{name:"Cancel"}).click();
	}
});

for (const [status, action] of [
	[409, "wait"],
	[409, "tab away"],
	[500, "refresh"],
] as const) {
	test(`adaptive save ${status}: ${action} during recovery`, async ({ page }) => {
		const recovery = Promise.withResolvers<void>();
		await openLearning(page, status, recovery.promise);
		const control = page.getByRole("switch", { name: "Adaptive learning" });
		const refresh = page.getByRole("button", { name: "Refresh Learning" });
		await page.keyboard.press("Tab");
		await expect(control).toBeFocused();
		await expect(control).toBeChecked();
		await page.keyboard.press("Space");
		try {
			await expect(control).toHaveCount(0);
			await expect(page.locator("#learning-preference-status")).toBeFocused();
			if (action !== "wait") {
				await page.keyboard.press("Tab");
				await expect(refresh).toBeFocused();
				if (action === "refresh") await page.keyboard.press("Enter");
			}
		} finally {
			recovery.resolve();
		}
		await expect(control).toBeVisible();
		await expect(control).not.toBeChecked();
		await expect(action === "wait" ? control : refresh).toBeFocused();
	});
}
