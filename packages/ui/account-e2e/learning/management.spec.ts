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
