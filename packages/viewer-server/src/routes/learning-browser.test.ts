import { once } from "node:events";
import { MemoryStore } from "@codemem/core";
import { serve } from "@hono/node-server";
import { expect, it, type TestContext, vi } from "vitest";
import {
	previewLearningConfirmation,
	recordLearningConfirmation,
} from "../../../core/src/learning-confirmation.js";
import { createLearningConfirmationMaintenance } from "../../../core/src/learning-confirmation-maintenance.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "../../../core/src/project.js";
import type { Page } from "../../../ui/account-e2e/learning-browser.js";
import { createApp } from "../index.js";

const from = "fixture/engine";
const to = "fixture/adapter";
const excerpt = "Run targeted tests first.";
const started = "2026-01-01T00:00:00.000Z";

const correction = "Run the integration suite first.";
function sourceMemory(
	store: MemoryStore,
	kind: "explicit_request" | "correction" = "explicit_request",
	passage = kind === "correction" ? correction : excerpt,
) {
	const session = store.db.prepare(
		"INSERT INTO sessions(started_at,project,cwd,metadata_json) VALUES(?,?,?,?)",
	);
	const add = (project: string) =>
		Number(
			session.run(
				started,
				project,
				`/${project}`,
				JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: project }),
			).lastInsertRowid,
		);
	add(to);
	const memoryId = store.remember(
		add(from),
		"decision",
		`Test order: ${kind}`,
		`${passage} Private suffix.`,
		0.9,
		[],
		{ actor_id: store.actorId, visibility: "private" },
		{ replicate: false },
	);
	return {
		repositoryIdentity: from,
		memoryId,
		memoryRev: store.get(memoryId)?.rev ?? 0,
		field: "body_text" as const,
		start: 0,
		end: passage.length,
		expectedExcerpt: passage,
		kind,
		requestKey: `browser-test-${kind}`,
		applicability: {
			version: 1,
			projectKey: from,
			branch: null,
			taskKey: "test",
			tool: "runner",
			toolVersion: "2",
			environment: "ci",
			validFrom: started,
			validUntil: null,
		},
	};
}

async function generate(store: MemoryStore) {
	const request = sourceMemory(store);
	recordLearningConfirmation(store, request, previewLearningConfirmation(store, request));
	await processEvidence(store);
}

async function processEvidence(store: MemoryStore) {
	const runner = createLearningConfirmationMaintenance(store, {
		enabled: true,
		repositoryIdentity: from,
	});
	if (!runner) throw new Error("Expected injected maintenance");
	try {
		await runner.tick();
	} finally {
		await runner.stop();
	}
}

async function listen(store: MemoryStore) {
	const host = "127.0.0.1";
	let port = 0;
	const authority = { getListenerAddress: () => ({ host, address: host, port }) };
	const app = createApp({
		storeFactory: () => store,
		viewerAuthority: authority,
		accountLink: authority,
	});
	const server = serve({ fetch: app.fetch, hostname: host, port });
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing loopback address");
	port = address.port;
	return { origin: `http://${host}:${port}`, server };
}

async function approve(page: Page, origin: string) {
	await page.goto(origin);
	await page.locator("#tabBtn-learning").click();
	await page.locator(".learning-toolbar select").selectOption(from);
	const review = page.getByRole("button", { name: /^Review evidence/ });
	await review.click();
	expect(
		await page.getByRole("region", { name: "Review evidence" }).locator("blockquote").innerText(),
	).toBe(excerpt);
	await page.getByRole("button", { name: "Approve lesson" }).click();
	await page.getByText("Decision saved.").waitFor();
	await review.click();
}

async function compare(page: Page) {
	const panel = page.getByRole("region", { name: "Cross-project comparison" });
	const press = (name: string) => panel.getByRole("button", { name, exact: true }).click();
	const status = panel.getByRole("status");
	await panel.locator("select").selectOption(to);
	expect(await panel.getByText("Preview comparison").count()).toBe(0);
	await press("Preview applicability");
	expect(await panel.locator("figcaption").innerText()).toContain(`From ${from} to ${to}`);
	await press("Confirm applicability");
	await status.getByText(/Applicability confirmed/).waitFor();
	for (const revoke of ["Revoke consent", "Revoke applicability"]) {
		await press("Preview comparison");
		await status.getByText("Comparison excludes this passage.").waitFor();
		await press("Confirm for this comparison");
		expect(await status.locator("blockquote").innerText()).toBe(excerpt);
		expect(await status.innerText()).toContain(`Simulated addition to ${to}`);
		await press(revoke);
		await status.getByText("Comparison excludes this passage.").waitFor();
		expect(await status.locator("blockquote").count()).toBe(0);
		expect(await panel.locator("select").isDisabled()).toBe(revoke === "Revoke consent");
	}
	await panel.getByText("Preview applicability").waitFor();
}

async function confirmEvidence(
	page: Page,
	store: MemoryStore,
	requests: ReturnType<typeof sourceMemory>[],
) {
	const panel = page
		.locator("details")
		.filter({ has: page.getByText("Confirm evidence", { exact: true }) });
	await panel.locator("summary").click();
	const count = () =>
		store.db.prepare("SELECT count(*) FROM project_learning_confirmations").pluck().get();
	for (const [index, request] of requests.entries()) {
		await panel.getByLabel("Memory ID").fill(String(request.memoryId));
		await panel.getByLabel("Task", { exact: true }).fill("test");
		await panel.getByLabel("Tool", { exact: true }).fill("runner");
		await panel.getByLabel("Tool version", { exact: true }).fill("2");
		await panel.getByLabel("Environment").fill("ci");
		await panel.getByLabel("Evidence type").selectOption(request.kind);
		await panel.getByLabel("Exact passage").fill(request.expectedExcerpt);
		await panel.getByRole("button", { name: "Preview evidence" }).click();
		expect(await panel.locator("blockquote").innerText()).toBe(request.expectedExcerpt);
		expect(count()).toBe(index);
		await panel.getByRole("button", { name: "Confirm this passage" }).click();
		await panel.getByText(/Evidence confirmed locally/).waitFor();
		expect(count()).toBe(index + 1);
	}
	expect(
		store.db.prepare("SELECT count(*) FROM project_learning_review_proposals").pluck().get(),
	).toBe(0);
	await processEvidence(store);
	await page.getByRole("button", { name: "Refresh Learning" }).click();
}

async function evidenceViewer(
	onTestFinished: TestContext["onTestFinished"],
	seed: (store: MemoryStore) => ReturnType<typeof sourceMemory>[],
) {
	const { launch } = await import("../../../ui/account-e2e/learning-browser.js");
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	const store = new MemoryStore(":memory:");
	onTestFinished(() => store.close());
	const requests = seed(store);
	const browser = await launch();
	onTestFinished(() => browser.close());
	const { origin, server } = await listen(store);
	onTestFinished(() => {
		server.close();
	});
	const page = await browser.newPage({ serviceWorkers: "block" });
	page.setDefaultTimeout(5000);
	await page.route("**/*", (route) =>
		new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
	);
	await page.goto(origin);
	await page.locator("#tabBtn-learning").click();
	await page.locator(".learning-toolbar select").selectOption(from);
	return { store, page, requests };
}

it.runIf(process.env.CODEMEM_LEARNING_BROWSER === "1")(
	"saves a daily comparison limit without turning on adaptive learning",
	async ({ onTestFinished }) => {
		const { page } = await evidenceViewer(onTestFinished, (db) => [sourceMemory(db)]);
		const limit = page.getByRole("spinbutton", { name: "Daily comparison limit" });
		expect(await limit.inputValue()).toBe("50");
		await limit.fill("15");
		await page.getByRole("button", { name: "Save limit" }).click();
		await page.getByText("Daily comparison limit saved.").waitFor();
		await page.reload();
		await page.locator("#tabBtn-learning").click();
		expect(await limit.inputValue()).toBe("15");
		await page.getByText("0 used today · 15 remaining.").waitFor();
		expect(await page.getByRole("switch", { name: "Adaptive learning" }).isChecked()).toBe(false);
	},
);

it.runIf(process.env.CODEMEM_LEARNING_BROWSER === "1")(
	"separates a recorded Git check from a model suggestion and hides it on opt-out",
	async ({ onTestFinished }) => {
		vi.stubEnv("CODEMEM_OBSERVER_RUNTIME", "codex_sidecar");
		vi.stubEnv("CODEMEM_CODEX_COMMAND", "codex");
		const { page } = await evidenceViewer(onTestFinished, (db) => [sourceMemory(db)]);
		let binding: string | undefined;
		await page.route("**/api/account/learning", async (route) => {
			const request = route.request().postDataJSON();
			if (request.operation.kind === "list" && binding) {
				const proposal = {
					id: "c".repeat(64),
					kind: "supersedes",
					rationale: "The job setting changed.",
					provider: "codex",
					requestedModel: "gpt-6-luna",
					newer: { title: "Updated job", body: "New value." },
					earlier: { title: "Original job", body: "Old value." },
					checkout: { branch: "main", commit: "123456789abc", matched: true },
				};
				return route.fulfill({
					json: { items: [], next: null, comparisons: { binding, proposals: [proposal] } },
				});
			}
			const response = await route.fetch();
			if (request.operation.kind === "setAdaptive" && request.operation.enabled)
				binding = (await response.json()).adaptive.binding;
			await route.fulfill({ response });
		});
		const toggle = page.getByRole("switch", { name: "Adaptive learning" });
		await toggle.click();
		await vi.waitFor(() => expect(binding).toBeDefined());
		await page.getByRole("button", { name: "Refresh Learning" }).click();
		await page.locator("summary").filter({ hasText: "Updated job" }).click();
		const check = page.getByText(
			"Git history confirms the workflow setting changed on main at 123456789abc.",
		);
		await check.waitFor();
		await toggle.click();
		await check.waitFor({ state: "detached" });
	},
);

it.runIf(process.env.CODEMEM_LEARNING_BROWSER === "1")(
	"previews, grants and withdraws a standing instruction and clears the preview on opt-out",
	async ({ onTestFinished }) => {
		const { page, requests, store } = await evidenceViewer(onTestFinished, (db) => {
			const request = sourceMemory(db);
			recordLearningConfirmation(db, request, previewLearningConfirmation(db, request));
			return [request];
		});
		const toggle = page.getByRole("switch", { name: "Adaptive learning" });
		expect(await page.locator("#adaptive-help").innerText()).toContain(
			"reconfirm standing instructions",
		);
		const panel = page
			.locator("details")
			.filter({ has: page.getByText("Standing instructions", { exact: true }) });
		expect(await panel.count()).toBe(0);
		await toggle.click();
		await panel.locator("summary").click();
		await panel.getByLabel("Confirmed memory ID").fill(String(requests[0].memoryId));
		const press = (name: string) => panel.getByRole("button", { name, exact: true }).click();
		await press("Preview standing instruction");
		expect(await panel.locator("mark").innerText()).toBe(excerpt);
		expect(await panel.locator("blockquote").innerText()).toBe(`${excerpt} Private suffix.`);
		expect(await panel.locator("dd").allTextContents()).toContain("Any branch");
		await press("Cancel");
		expect(
			store.db.prepare("SELECT count(*) FROM project_learning_standing_intent").pluck().get(),
		).toBe(0);
		await press("Preview standing instruction");
		await press("Confirm standing instruction");
		await panel.getByText("Standing instruction saved locally.").waitFor();
		await press("Preview standing instruction");
		await press("Withdraw standing instruction");
		await panel.getByText("Standing instruction withdrawn.").waitFor();
		expect(
			store.db.prepare("SELECT generation,binding FROM project_learning_standing_intent").get(),
		).toEqual({ generation: 2, binding: null });
		await press("Preview standing instruction");
		await panel.locator("mark").waitFor();
		await toggle.click();
		await panel.waitFor({ state: "detached" });
		await toggle.click();
		await panel.waitFor();
		expect(await panel.locator("blockquote").count()).toBe(0);
	},
	30000,
);

it.runIf(process.env.CODEMEM_LEARNING_BROWSER === "1")(
	"confirms a full textarea with stored CRLF and shows unrestricted dimensions",
	async ({ onTestFinished }) => {
		const stored = `${"a".repeat(4094)}\r\nb`;
		const { page, store, requests } = await evidenceViewer(onTestFinished, (db) => [
			sourceMemory(db, "explicit_request", stored),
		]);
		const panel = page
			.locator("details")
			.filter({ has: page.getByText("Confirm evidence", { exact: true }) });
		await panel.locator("summary").click();
		await panel.getByLabel("Memory ID").fill(String(requests[0].memoryId));
		await panel.getByLabel("Task", { exact: true }).fill("test");
		await panel.getByLabel("Tool", { exact: true }).fill("runner");
		await panel.getByLabel("Tool version", { exact: true }).fill("2");
		await panel.getByLabel("Evidence type").selectOption("explicit_request");
		await panel.getByLabel("Exact passage").fill(stored.replace("\r\n", "\n"));
		await panel.getByRole("button", { name: "Preview evidence" }).click();
		await panel.getByRole("button", { name: "Confirm this passage" }).waitFor();
		const labels = await panel.locator("dd").allTextContents();
		const reply = page.waitForResponse(
			(response) =>
				response.url().endsWith("/api/account/learning") &&
				response.request().postDataJSON().operation.kind === "confirmSource",
		);
		await panel.getByRole("button", { name: "Confirm this passage" }).click();
		expect.soft((await reply).status()).toBe(200);
		expect(labels).toEqual(expect.arrayContaining(["Any branch", "Any environment"]));
		expect(
			store.db.prepare("SELECT count(*) FROM project_learning_confirmations").pluck().get(),
		).toBe(1);
	},
	30000,
);

it.runIf(process.env.CODEMEM_LEARNING_BROWSER === "1")(
	"creates and withdraws a shadow replacement through the built Viewer",
	async ({ onTestFinished }) => {
		const { store, page, requests } = await evidenceViewer(onTestFinished, (db) => [
			sourceMemory(db),
			sourceMemory(db, "correction"),
		]);
		await confirmEvidence(page, store, requests);
		const press = (name: string) => page.getByRole("button", { name, exact: true }).click();
		for (const passage of [excerpt, correction]) {
			await page.getByRole("button", { name: new RegExp(`Review evidence.*${passage}`) }).click();
			await press("Approve lesson");
			await page.getByText("Decision saved.").waitFor();
		}
		await page.getByRole("button", { name: /Review evidence.*integration suite/ }).click();
		await press("Choose original lesson");
		const panel = page.getByRole("region", { name: "Replace earlier guidance" });
		await panel.locator("select").selectOption({ label: excerpt });
		await press("Preview replacement");
		await panel.getByText("Correction", { exact: false }).first().waitFor();
		expect(await panel.locator("blockquote").allInnerTexts()).toEqual([excerpt, correction]);
		await press("Cancel preview");
		expect(
			store.db.prepare("SELECT count(*) FROM learning_claim_relationships").pluck().get(),
		).toBe(0);
		await press("Preview replacement");
		await press("Confirm replacement");
		await panel.getByText("Replacement confirmed.").waitFor();
		await press("Undo decision");
		await page.getByText("Decision saved.").waitFor();
		await page.getByRole("button", { name: /Review evidence.*targeted tests/ }).click();
		await press("Undo decision");
		await page.getByText("Decision saved.").waitFor();
		await page.getByRole("button", { name: /Review evidence.*integration suite/ }).click();
		await press("Choose original lesson");
		await panel.locator("select").selectOption({ label: excerpt });
		await press("Preview replacement");
		await press("Confirm withdrawal");
		await panel.getByText("Replacement withdrawn.").waitFor();
		expect(
			store.db.prepare("SELECT generation,active FROM project_learning_replacements").get(),
		).toEqual({ generation: 2, active: 0 });
	},
	30000,
);

it.runIf(process.env.CODEMEM_LEARNING_BROWSER === "1")(
	"approves generated evidence and independently revokes shadow decisions in Chromium",
	async ({ onTestFinished }) => {
		const { launch } = await import("../../../ui/account-e2e/learning-browser.js");
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		const store = new MemoryStore(":memory:");
		onTestFinished(() => store.close());
		await generate(store);
		const browser = await launch();
		onTestFinished(() => browser.close());
		const { origin, server } = await listen(store);
		onTestFinished(() => {
			server.close();
		});
		const page: Page = await browser.newPage({ serviceWorkers: "block" });
		page.setDefaultTimeout(5000);
		const actions: string[] = [];
		await page.route("**/*", (route) => {
			const request = route.request();
			const url = new URL(request.url());
			if (url.origin !== origin) return route.abort();
			if (url.pathname === "/api/account/learning") {
				const { operation, repositoryIdentity } = request.postDataJSON();
				actions.push(`${repositoryIdentity}:${operation.decision?.action ?? operation.kind}`);
			}
			if (url.pathname === "/api/pack") actions.push("pack");
			return route.continue();
		});
		await approve(page, origin);
		const changes = () => store.db.prepare("SELECT total_changes()").pluck().get();
		const before = changes();
		await compare(page);
		expect(changes()).toBe(before);
		expect(
			actions.filter(
				(action) => !["undefined:preferences", `${from}:detail`, `${from}:list`].includes(action),
			),
		).toEqual([`${from}:approve`]);
		expect(
			store.db
				.prepare(
					"SELECT json_extract(scope_json,'$.projectKey') FROM project_learning_confirmations",
				)
				.pluck()
				.all(),
		).toEqual([from]);
	},
	30000,
);
