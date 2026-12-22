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
		budget: { binding: "f".repeat(64), limit: 20, attempts: 2, clockPaused: false },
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

test("review a suggestion and preview confirmed evidence without making a decision", async ({page},info)=>{
	await openLearning(page,409,Promise.resolve());
	const project="sample-library";
	const binding=preferences("initial").adaptive.binding;
	const subscription={provider:"codex",model:"gpt-6-luna"};
	const proposal={
		id:"1".repeat(64),token:"2".repeat(64),rating:null,kind:"supersedes",
		provider:subscription.provider,requestedModel:subscription.model,
		newer:{title:"Workspace tests",body:"Run pnpm test from the workspace root."},
		earlier:{title:"Package tests",body:"Run npm test in each package directory."},
		rationale:"The workspace now runs all package tests from a single command.",
		checkout:{branch:"main",commit:"123456789abc",matched:true},
	};
	const excerpt=proposal.newer.body;
	const choice={memoryId:42,action:"standing_project",previewToken:"3".repeat(64),excerpt};
	const preview={...choice,memoryRev:2,field:"body_text",origin:"correction",body:excerpt+"\nCheck the report before merging.",start:0,end:excerpt.length,
		scope:{version:1,projectKey:project,taskKey:"test",tool:"pnpm",toolVersion:"12",branch:null,environment:"CI",validFrom:"2026-01-01T00:00:00.000Z",validUntil:null}};
	const initial=preferences("initial");
	const lesson={displayRevision:"4".repeat(64),channel:"review",version:0,status:"pending"};
	const responses:Record<string,unknown>={
		preferences:{...initial,adaptive:{...initial.adaptive,subscription}},
		projectActivity:{active:[project]},
		list:{items:[{...lesson,title:"Run workspace tests",hasConflict:false}],next:null,comparisons:{binding,proposals:[proposal]}},
		detail:{
			displayRevision:lesson.displayRevision,channel:"review",approvalToken:"5".repeat(64),
			state:{...lesson,correction:null,scope:null,snoozeUntilMs:null,approvalNeedsRefresh:false},
			claims:[{role:"supports",source:{memoryId:42,memoryRev:2,origin:"correction",excerpt},scope:preview.scope,evidence:[]}],
		},
		listStanding:{items:[choice],next:null},previewStanding:preview,
	};
	const requests:string[]=[];
	await page.route("**/api/sync/projects?*",route=>route.fulfill({json:{
		projects:[{repository_identity:project,display_project:project}],has_more:false,
	}}));
	await page.route("**/api/account/learning",route=>{
		const {operation}=route.request().postDataJSON();
		requests.push(operation.kind);
		return route.fulfill({json:responses[operation.kind]??{}});
	});
	await applyStyles(page);
	await page.getByRole("button",{name:"Refresh Learning"}).click();
	await page.getByRole("combobox").click();
	await page.getByRole("option",{name:project}).click();
	await page.getByText(/Workspace tests.*May replace/).click();
	const review=page.locator(".learning-proposals");
	await expect(review.locator("summary")).toHaveCSS("list-style-type","none");
	await expect(review.locator("summary")).toHaveCSS("display","flex");
	await expect(review.locator("blockquote")).toHaveText([proposal.earlier.body,excerpt]);
	await expect(review.getByRole("button",{name:"Accurate",exact:true})).toBeVisible();
	await expect(page.locator('input[name="memoryId"]:visible')).toHaveCount(0);
	await page.getByText("Standing instructions",{exact:true}).click();
	await page.getByRole("button",{name:"Show confirmed evidence"}).click();
	await page.getByRole("button",{name:/Preview standing instruction/}).click();
	await expect(page.locator("mark")).toHaveText(excerpt);
	await expect(page.getByRole("button",{name:"Confirm standing instruction"})).toBeVisible();
	for(const width of [1100,375]){
		await page.setViewportSize({width,height:800});
		expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
		await page.screenshot({path:info.outputPath(`learning-${width}.png`),fullPage:true});
	}
	await page.getByText("Standing instructions",{exact:true}).click();
	await page.getByRole("button",{name:/Review evidence\s*: Run workspace tests/}).click();
	await page.getByText("Correct lesson",{exact:true}).click();
	await expect(page.getByLabel("Corrected wording")).toHaveValue(excerpt);
	await page.getByText("Narrow scope",{exact:true}).click();
	await expect(page.getByLabel("Task",{exact:true})).toBeDisabled();
	await expect(page.getByLabel("Branch",{exact:true})).toBeEditable();
	await expect(page.getByLabel("Tool version")).toBeHidden();
	for(const width of [375,1100]){
		await page.setViewportSize({width,height:800});
		expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
		await page.screenshot({path:info.outputPath(`learning-lesson-${width}.png`),fullPage:true});
	}
	expect(requests.filter(kind=>!Object.hasOwn(responses,kind))).toEqual([]);
});

async function applyStyles(page:Page){
	const root=resolve(import.meta.dirname,"../../static");
	for(const name of ["tokens.css","themes.css","controls.css"])await page.addStyleTag({path:resolve(root,name)});
	const html=readFileSync(resolve(root,"index.html"),"utf8");
	await page.addStyleTag({content:html.slice(html.indexOf("<style>")+7,html.lastIndexOf("</style>"))});
}

for (const width of [375, 1100]) {
	test(`Learning actions and delayed review mode saves at ${width}px`, async ({ page }, info) => {
		await page.setViewportSize({ width, height: 640 });
		await openLearning(page, 409, Promise.resolve());
		await applyStyles(page);
		const save = Promise.withResolvers<void>();
		const failure = Promise.withResolvers<void>();
		let history = {
			enabled: true, binding: "a".repeat(64), mode: "on_demand", next: null,
			attempts: Array.from({ length: 5 }, () => ({
				anchor: crypto.randomUUID(), token: "c".repeat(64), active: true,
				startedAt: "2026-12-19T10:00:00Z", ratings: [],
			})),
		};
		await page.route("**/api/account/learning", async (route) => {
			const { operation } = route.request().postDataJSON();
			if (operation.kind === "trainingHistory") return route.fulfill({ json: history });
			if (operation.mode === "intensive") {
				await failure.promise;
				return route.fulfill({ status: 500, json: {} });
			}
			await save.promise;
			history = { ...history, binding: "b".repeat(64), mode: "active" };
			return route.fulfill({ json: history });
		});
		const button = (name: string) => page.getByRole("button", { name, exact: true });
		await button("Manage training and feedback").click();
		const active = page.getByRole("radio", { name: "Active" });
		const intensive = page.getByRole("radio", { name: "Intensive" });
		await active.evaluate((el) => el.scrollIntoView({ block: "start" }));
		const scroll = await page.evaluate(() => scrollY);
		expect(scroll).toBeGreaterThan(0);
		const section = page.locator(".training-history");
		const height = await section.evaluate((el) => el.getBoundingClientRect().height);
		const refresh = button("Refresh feedback");
		const checkPosition = async () => {
			expect(await page.evaluate(() => scrollY)).toBe(scroll);
			await expect(section.locator(".learning-placeholder")).toHaveCount(0);
		};
		await active.click();
		await expect(refresh).toHaveAttribute("aria-busy", "true");
		await expect(active).toBeChecked();
		await expect(active).toBeFocused();
		await checkPosition();
		expect(await section.evaluate((el) => el.getBoundingClientRect().height)).toBe(height);
		save.resolve();
		await expect(refresh).toHaveAttribute("aria-busy", "false");
		await expect(active).toBeFocused();
		await expect(active).toBeChecked();
		await checkPosition();
		await page.screenshot({ path: info.outputPath(`learning-actions-${width}.png`), fullPage: true });
		await active.press("ArrowRight");
		await expect(refresh).toHaveAttribute("aria-busy", "true");
		await expect(intensive).toBeFocused();
		await expect(intensive).toBeChecked();
		await checkPosition();
		failure.resolve();
		await expect(refresh).toHaveAttribute("aria-busy", "false");
		await expect(section.getByRole("status")).toContainText("Refresh");
		await expect(section.getByRole("status")).toBeInViewport({ ratio: 1 });
		await page.screenshot({ path: info.outputPath(`learning-failure-${width}.png`) });
		await expect(active).toBeChecked();
		await expect(intensive).toBeFocused();
		await expect(active).toBeDisabled();
		await checkPosition();
		const metrics = (name: string) => button(name).evaluate((el) => {
			const { fontFamily, fontSize, fontWeight, lineHeight, padding, height } = getComputedStyle(el);
			return { fontFamily, fontSize, fontWeight, lineHeight, padding, height };
		});
		const reference = await metrics("Refresh Learning");
		await page.getByText("Comparison limit and delivery preferences").click();
		expect(await metrics("Save limit")).toEqual(reference);
		expect(await metrics("Refresh feedback")).toEqual(reference);
		await refresh.click();
		await expect(active).toBeEnabled();
		await expect(active).toBeChecked();
	});
}

test("feedback actions fit narrow and wide Learning views",async({page},info)=>{
	await openLearning(page,409,Promise.resolve());
	await page.route("**/api/account/learning",route=>route.fulfill({json:{
		enabled:true,binding:"a".repeat(64),next:null,
		attempts:[{anchor:crypto.randomUUID(),token:"b".repeat(64),active:true,
			startedAt:"2026-12-19T10:00:00Z",ratings:[{rating:"incorrect_replacement",target:crypto.randomUUID(),memory:"Use the shared printer profile for every label job"},
				{rating:"wrong",target:crypto.randomUUID(),memory:null}]}],
	}}));
	await applyStyles(page);
	const section=page.locator(".training-history");
	await section.getByRole("button",{name:"Manage training and feedback"}).click();
	for(const width of [320,1100]){
		await page.setViewportSize({width,height:740});
		await expect(section.getByText("Incorrect replacement",{exact:false})).toBeVisible();
		await section.getByRole("button",{name:"Delete feedback"}).click();
		await expect(section.getByRole("button",{name:"Confirm deletion"})).toBeVisible();
		expect(await section.evaluate(el=>el.scrollWidth<=el.clientWidth&&el.getBoundingClientRect().right<=innerWidth)).toBe(true);
		await section.getByRole("button",{name:"Cancel"}).click();
		await section.getByRole("button",{name:"Delete all feedback"}).click();
		await expect(section.getByRole("button",{name:"Confirm deletion"})).toBeVisible();
		expect(await section.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
		await section.screenshot({path:info.outputPath(`training-history-${width}.png`)});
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
		const disclosure = page.locator(".learning-settings > details > summary");
		await page.getByRole("button", { name: "Manage training and feedback" }).press("Tab");
		await expect(control).toBeFocused();
		await expect(control).toBeChecked();
		await page.keyboard.press("Space");
		try {
			await expect(control).toHaveCount(0);
			await expect(page.locator("#learning-preference-status")).toBeFocused();
			if (action === "tab away") {
				await page.keyboard.press("Tab");
				await expect(disclosure).toBeFocused();
			}
			if (action === "refresh") await refresh.press("Enter");
		} finally {
			recovery.resolve();
		}
		await expect(control).toBeVisible();
		await expect(control).not.toBeChecked();
		const target = { wait: control, "tab away": disclosure, refresh };
		await expect(target[action]).toBeFocused();
	});
}
