import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createCheckoutEvidence } from "./learning-checkout-evidence.js";
import { workspaceVitestCheckout } from "./learning-checkout-workspace.js";
import { resolveGitRepositoryIdentity } from "./project.js";

let parent: string;
let root: string;
let member: string;
let directory: string;
let modules: string;
let target: string;
let link: string;
let yaml: string;
const version = "4.1.11";
const packages = "packages: ['packages/*']\n";
const catalog = "catalogs:\n  test:\n    vitest: ^4.1.0\n";

function declare(range: string) {
	writeFileSync(
		join(member, "package.json"),
		JSON.stringify({ devDependencies: { vitest: range } }),
	);
}
function install(path: string) {
	mkdirSync(path, { recursive: true });
	writeFileSync(join(path, "package.json"), JSON.stringify({ name: "vitest", version }));
}
function connect(path: string) {
	symlinkSync(relative(modules, path), link, "dir");
}
beforeEach(() => {
	parent = realpathSync(mkdtempSync(join(tmpdir(), "workspace-checkout-")));
	root = join(parent, "repo");
	member = join(root, "packages", "engine");
	directory = join(member, "src");
	modules = join(member, "node_modules");
	link = join(modules, "vitest");
	target = join(root, "node_modules", ".pnpm", "vitest@4.1.11", "node_modules", "vitest");
	yaml = join(root, "pnpm-workspace.yaml");
	mkdirSync(directory, { recursive: true });
	mkdirSync(modules);
	execFileSync("git", ["init", "--quiet", root], {
		env: { PATH: process.env.PATH, HOME: parent, GIT_CONFIG_NOSYSTEM: "1" },
	});
	writeFileSync(join(root, "package.json"), "{}");
	writeFileSync(yaml, packages + catalog);
	declare("catalog:test");
	install(target);
	connect(target);
});
afterEach(() => rmSync(parent, { recursive: true, force: true }));

function register(signal = new AbortController().signal) {
	return workspaceVitestCheckout({ root, member, directory }, signal);
}
async function observation() {
	const registration = await register();
	if (!registration) throw new Error("Missing workspace registration");
	const cache = createCheckoutEvidence();
	const refresh = (signal = new AbortController().signal) =>
		cache.refresh(registration.inputs, () => registration.discover(signal));
	return { refresh, read: () => cache.read(directory) };
}
it.each(["named", "default", "npm", "local"])(
	"verifies %s workspace membership and exact installed patch",
	async (mode) => {
		if (mode === "default") {
			writeFileSync(yaml, `${packages}catalog:\n  vitest: '~4.1.0'\n`);
			declare("catalog:");
		}
		if (mode === "npm") {
			renameSync(yaml, `${yaml}.old`);
			writeFileSync(
				join(root, "package.json"),
				JSON.stringify({ workspaces: ["packages/engine"] }),
			);
			declare(version);
		}
		if (mode === "local" || mode === "npm") {
			renameSync(link, `${link}.old`);
			install(link);
		}
		const cache = await observation();
		expect(await cache.refresh()).toEqual({
			version,
			repositoryIdentity: resolveGitRepositoryIdentity(directory)?.identity,
		});
	},
);

it.each([
	["exclusion", `packages: ['packages/*','!packages/engine']\n${catalog}`],
	["leading exclusion", `packages: ['!packages/engine','packages/*']\n${catalog}`],
	[
		"aliased catalog",
		`${packages}versions: &versions {vitest: ^4.1.0}\ncatalogs: {test: *versions}\n`,
	],
	[
		"conflicting defaults",
		`${packages}catalog: {vitest: ^4.1.0}\n${catalog}  default: {vitest: ^4.1.0}\n`,
	],
	["different member", `packages: ['packages/other']\n${catalog}`],
	["unknown exclusion", `packages: ['packages/*','!packages/e*']\n${catalog}`],
	["missing catalog", packages],
	["incompatible patch", packages + catalog.replace("^4.1.0", "4.1.10")],
	["duplicate key", packages + catalog + catalog],
	["invalid YAML", `${packages}catalogs: [`],
	["ambiguous files", packages + catalog],
])("declines %s", async (reason, text) => {
	writeFileSync(yaml, text);
	if (reason === "ambiguous files")
		writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
	const cache = await observation();
	expect(await cache.refresh()).toBeNull();
});

it.each([
	"catalog",
	"declaration",
	"nested override",
	"nested install",
	"target",
	"link",
	"nested Git",
])("retires cached facts after %s drift", async (reason) => {
	const cache = await observation();
	expect(await cache.refresh()).toMatchObject({ version });
	if (reason === "catalog") renameSync(yaml, `${yaml}.old`);
	if (reason === "declaration") declare("catalog:missing");
	if (reason === "nested override") writeFileSync(join(directory, "package.json"), "{}");
	if (reason === "nested install") install(join(directory, "node_modules", "vitest"));
	if (reason === "target") renameSync(target, `${target}.old`);
	if (reason === "nested Git") mkdirSync(join(root, "node_modules", ".pnpm", ".git"));
	if (reason === "link") {
		const other = join(root, "node_modules", "vitest");
		install(other);
		renameSync(link, `${link}.old`);
		connect(other);
	}
	expect(cache.read()).toBeNull();
	expect(await cache.refresh()).toBeNull();
});

it("accepts an absolute in-repository link at the 64-path watch limit", async () => {
	directory = join(member, ...Array(7).fill("nested"));
	mkdirSync(directory, { recursive: true });
	const absolute = join(root, "node_modules", ".pnpm", "tools", "vitest");
	install(absolute);
	renameSync(link, `${link}.old`);
	symlinkSync(absolute, link, "dir");
	expect((await register())?.inputs.paths).toHaveLength(64);
	const cache = await observation();
	expect(await cache.refresh()).toMatchObject({ version });
});

it("declines a workspace whose nested overrides exceed the watch limit", async () => {
	directory = join(member, ...Array(16).fill("nested"));
	mkdirSync(directory, { recursive: true });
	expect(await register()).toBeNull();
});

it("declines external links and a different working directory", async () => {
	expect(
		await workspaceVitestCheckout({ root, member, directory: root }, new AbortController().signal),
	).toBeNull();
	const outside = join(parent, "vitest");
	install(outside);
	renameSync(link, `${link}.old`);
	connect(outside);
	expect(await register()).toBeNull();
});

it("does not publish cancelled or concurrently changed metadata", async () => {
	expect(await register(AbortSignal.abort())).toBeNull();
	const cache = await observation();
	const controller = new AbortController();
	const cancelled = cache.refresh(controller.signal);
	controller.abort();
	expect(await cancelled).toBeNull();
	const pending = cache.refresh();
	renameSync(yaml, `${yaml}.old`);
	writeFileSync(yaml, packages + catalog);
	expect(await pending).toBeNull();
	expect(cache.read()).toBeNull();
	expect(await cache.refresh()).toMatchObject({ version });
});
