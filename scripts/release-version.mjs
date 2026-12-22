#!/usr/bin/env node

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";

// Plain X.Y.Z plus the prerelease tags the Release workflow already
// recognizes for npm dist-tag routing (alpha/beta/rc; see .github/workflows/release.yml).
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/;
const SEMVER_FORMAT = "X.Y.Z or X.Y.Z-{alpha,beta,rc}.N";
const CORE_VERSION_RE = /^(export\s+const\s+VERSION\s*=\s*")([^"]+)(";\s*)$/m;
const CORE_TEST_VERSION_RE = /^(\s*expect\(VERSION\)\.toBe\(")([^"]+)("\);\s*)$/m;
// OpenCode Desktop shows this version when it asks whether to trust the plugin.
const DESKTOP_VERSION_RE = /^(version\s*=\s*")([^"]+)("\s*)$/m;
const PLUGIN_PIN_RE = /^(const\s+PINNED_BACKEND_VERSION\s*=\s*")([^"]+)(";\s*)$/m;
// Claude Code and Codex install the plugin from these files on the default branch, so they
// pin the latest stable release, and a prerelease `set` leaves them alone. Package versions,
// the core VERSION export and the OpenCode PINNED_BACKEND_VERSION ship inside npm packages
// published on the matching dist-tag, so they follow every release, prereleases included.
const PLUGIN_MANIFEST_FILES = [
	".claude-plugin/marketplace.json",
	"plugins/claude/.claude-plugin/plugin.json",
	"plugins/codex/.codex-plugin/plugin.json",
	"plugins/codex/.mcp.json",
];
/** Snapshot keys read from the plugin manifests, and the file each comes from. */
const PLUGIN_MANIFEST_KEYS = {
	claude_plugin_manifest: "plugins/claude/.claude-plugin/plugin.json",
	marketplace_metadata: ".claude-plugin/marketplace.json",
	marketplace_plugin: ".claude-plugin/marketplace.json",
	codex_plugin_manifest: "plugins/codex/.codex-plugin/plugin.json",
	claude_mcp_cli: "plugins/claude/.claude-plugin/plugin.json",
	claude_mcp_embeddings: "plugins/claude/.claude-plugin/plugin.json",
	codex_mcp_cli: "plugins/codex/.mcp.json",
	codex_mcp_embeddings: "plugins/codex/.mcp.json",
};
const REQUIRED_REPO_MARKERS = [
	"packages/core/package.json",
	"packages/embeddings/package.json",
	"packages/cli/package.json",
	"packages/opencode-plugin/package.json",
	"packages/mcp-server/package.json",
	"packages/viewer-server/package.json",
	"packages/pi-extension/package.json",
	"packages/core/src/index.ts",
	"packages/core/src/index.test.ts",
	"packages/cli/.opencode/plugins/codemem.js",
	"packages/opencode-plugin/.opencode/lib/runtime.js",
	"packages/opencode-plugin/gui/plugin.toml",
	"plugins/claude/.claude-plugin/plugin.json",
	".claude-plugin/marketplace.json",
	"plugins/codex/.codex-plugin/plugin.json",
	"plugins/codex/.mcp.json",
];

function validateSemver(version) {
	if (!SEMVER_RE.test(version)) {
		throw new Error(`Invalid version '${version}'. Expected format: ${SEMVER_FORMAT}`);
	}
}

export function isPrerelease(version) {
	return version.includes("-");
}

/** Numeric order of the X.Y.Z part of two versions: negative, zero or positive. */
function compareBase(left, right) {
	const parts = (version) => version.split("-")[0].split(".").map(Number);
	const [a, b] = [parts(left), parts(right)];
	for (let index = 0; index < 3; index += 1) {
		if (a[index] !== b[index]) return a[index] - b[index];
	}
	return 0;
}

function isWithinRoot(root, candidate) {
	const rel = relative(root, candidate);
	return rel === "" || (!rel.startsWith("..") && rel !== "..");
}

function resolveManagedPath(root, relativePath) {
	const resolvedRoot = resolve(root);
	const resolvedPath = resolve(resolvedRoot, relativePath);
	if (!isWithinRoot(resolvedRoot, resolvedPath)) {
		throw new Error(`Managed path escapes repo root: ${relativePath}`);
	}
	return resolvedPath;
}

function ensureManagedRepoRoot(root) {
	const resolvedRoot = resolve(root);
	for (const marker of REQUIRED_REPO_MARKERS) {
		if (!existsSync(resolveManagedPath(resolvedRoot, marker))) {
			throw new Error(`Expected a codemem repo root with managed file: ${marker}`);
		}
	}
	return resolvedRoot;
}

function readText(path) {
	return readFileSync(path, "utf8");
}

function writeText(path, content) {
	writeFileSync(path, content, "utf8");
}

function loadJson(path, context) {
	const value = JSON.parse(readText(path));
	if (!value || Array.isArray(value) || typeof value !== "object") {
		throw new Error(`${context} must be an object`);
	}
	return value;
}

function expectObject(value, context) {
	if (!value || Array.isArray(value) || typeof value !== "object") {
		throw new Error(`${context} must be an object`);
	}
	return value;
}

function expectArray(value, context) {
	if (!Array.isArray(value)) {
		throw new Error(`${context} must be a list`);
	}
	return value;
}

function detectJsonIndent(text) {
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trimStart();
		if (!trimmed || trimmed === line) {
			continue;
		}
		return line.slice(0, line.length - trimmed.length);
	}
	return "  ";
}

function dumpJson(payload, indent) {
	return `${JSON.stringify(payload, null, indent)}\n`;
}

function replaceSingle(text, regex, version, context) {
	if (!regex.test(text)) {
		throw new Error(context);
	}
	return text.replace(regex, `$1${version}$3`);
}

function extractSingle(text, regex, context) {
	const match = text.match(regex);
	if (!match) {
		throw new Error(context);
	}
	return match[2];
}

function extractPackageVersion(root, relativePath) {
	const value = loadJson(resolveManagedPath(root, relativePath), relativePath).version;
	if (typeof value !== "string") {
		throw new Error(`${relativePath} version must be text`);
	}
	return value;
}

function setPackageVersion(root, relativePath, version, writes, changed) {
	const path = resolveManagedPath(root, relativePath);
	const currentText = readText(path);
	const payload = loadJson(path, relativePath);
	if (payload.version === version) {
		return;
	}
	payload.version = version;
	writes.set(path, dumpJson(payload, detectJsonIndent(currentText)));
	changed.push(relativePath);
}

function parseMcpPackageSpec(spec, context) {
	const match = spec?.match(/^(codemem|@codemem\/embeddings)(?:@(.+))?$/);
	if (!match || (match[2] !== undefined && !SEMVER_RE.test(match[2]))) {
		throw new Error(`${context} invalid --package spec: ${spec}`);
	}
	return { name: match[1] === "codemem" ? "cli" : "embeddings", version: match[2] ?? "" };
}

function readMcpPackagePins(launcher, context) {
	expectObject(launcher, context);
	if (launcher.command !== "npx") {
		throw new Error(`${context} command must be npx`);
	}
	const args = expectArray(launcher.args, `${context} args`);
	if (args.some((arg) => typeof arg !== "string" || !arg.trim())) {
		throw new Error(`${context} args must contain nonempty strings`);
	}
	const pins = {};
	let executableIndex = -1;
	for (let index = 0; index < args.length; index += 1) {
		if (["-y", "--yes", "--offline"].includes(args[index])) continue;
		if (args[index] === "-p" || args[index].startsWith("--package=")) {
			throw new Error(`${context} package specs must use separate --package arguments`);
		}
		if (args[index] !== "--package") {
			executableIndex = index;
			break;
		}
		const specIndex = index + 1;
		const { name, version } = parseMcpPackageSpec(args[specIndex], context);
		if (pins[name]) throw new Error(`${context} duplicate ${name} --package spec`);
		pins[name] = { index: specIndex, version };
		index = specIndex;
	}
	if (!pins.cli || !pins.embeddings) {
		throw new Error(`${context} requires codemem and @codemem/embeddings --package specs`);
	}
	if (
		args[executableIndex] !== "codemem" ||
		args[executableIndex + 1] !== "mcp"
	) {
		throw new Error(`${context} must run codemem mcp after --package specs`);
	}
	if (args.slice(executableIndex + 2).some(
		(arg) => arg === "--package" || arg === "-p" || arg.startsWith("--package="),
	)) {
		throw new Error(`${context} --package specs must precede the executable`);
	}
	return pins;
}

function setMcpPackagePins(launcher, version, context) {
	const pins = readMcpPackagePins(launcher, context);
	const changed = pins.cli.version !== version || pins.embeddings.version !== version;
	launcher.args[pins.cli.index] = `codemem@${version}`;
	launcher.args[pins.embeddings.index] = `@codemem/embeddings@${version}`;
	return changed;
}

export function readVersions(root) {
	const repoRoot = ensureManagedRepoRoot(root);
	const claudePlugin = loadJson(
		resolveManagedPath(repoRoot, "plugins/claude/.claude-plugin/plugin.json"),
		"plugins/claude/.claude-plugin/plugin.json",
	);
	const marketplace = loadJson(
		resolveManagedPath(repoRoot, ".claude-plugin/marketplace.json"),
		".claude-plugin/marketplace.json",
	);
	const codexPlugin = loadJson(
		resolveManagedPath(repoRoot, "plugins/codex/.codex-plugin/plugin.json"),
		"plugins/codex/.codex-plugin/plugin.json",
	);
	const claudeMcpPins = readMcpPackagePins(
		claudePlugin.mcpServers?.codemem,
		"plugins/claude/.claude-plugin/plugin.json MCP launcher",
	);
	const codexMcp = loadJson(
		resolveManagedPath(repoRoot, "plugins/codex/.mcp.json"),
		"plugins/codex/.mcp.json",
	);
	const codexMcpPins = readMcpPackagePins(codexMcp.codemem, "plugins/codex/.mcp.json MCP launcher");
	const metadata = expectObject(
		marketplace.metadata,
		".claude-plugin/marketplace.json metadata",
	);
	const plugins = expectArray(
		marketplace.plugins,
		".claude-plugin/marketplace.json plugins",
	);
	const codememPlugin = plugins.find(
		(plugin) => plugin && !Array.isArray(plugin) && typeof plugin === "object" && plugin.name === "codemem",
	);
	if (!codememPlugin) {
		throw new Error(".claude-plugin/marketplace.json missing codemem plugin entry");
	}

	return {
		core_package: extractPackageVersion(repoRoot, "packages/core/package.json"),
		embeddings_package: extractPackageVersion(repoRoot, "packages/embeddings/package.json"),
		cli_package: extractPackageVersion(repoRoot, "packages/cli/package.json"),
		opencode_plugin_package: extractPackageVersion(repoRoot, "packages/opencode-plugin/package.json"),
		mcp_server_package: extractPackageVersion(repoRoot, "packages/mcp-server/package.json"),
		viewer_server_package: extractPackageVersion(repoRoot, "packages/viewer-server/package.json"),
		pi_extension_package: extractPackageVersion(repoRoot, "packages/pi-extension/package.json"),
		core_runtime: extractSingle(
			readText(resolveManagedPath(repoRoot, "packages/core/src/index.ts")),
			CORE_VERSION_RE,
			"Could not find VERSION export in packages/core/src/index.ts",
		),
		core_runtime_test: extractSingle(
			readText(resolveManagedPath(repoRoot, "packages/core/src/index.test.ts")),
			CORE_TEST_VERSION_RE,
			"Could not find VERSION assertion in packages/core/src/index.test.ts",
		),
		cli_plugin_pin: extractSingle(
			readText(resolveManagedPath(repoRoot, "packages/cli/.opencode/plugins/codemem.js")),
			PLUGIN_PIN_RE,
			"Could not find PINNED_BACKEND_VERSION in packages/cli/.opencode/plugins/codemem.js",
		),
		opencode_plugin_pin: extractSingle(
			readText(resolveManagedPath(repoRoot, "packages/opencode-plugin/.opencode/lib/runtime.js")),
			PLUGIN_PIN_RE,
			"Could not find PINNED_BACKEND_VERSION in packages/opencode-plugin/.opencode/lib/runtime.js",
		),
		opencode_desktop_plugin: extractSingle(
			readText(resolveManagedPath(repoRoot, "packages/opencode-plugin/gui/plugin.toml")),
			DESKTOP_VERSION_RE,
			"Could not find version in packages/opencode-plugin/gui/plugin.toml",
		),
		claude_plugin_manifest: String(claudePlugin.version ?? ""),
		marketplace_metadata: String(metadata.version ?? ""),
		marketplace_plugin: String(codememPlugin.version ?? ""),
		codex_plugin_manifest: String(codexPlugin.version ?? ""),
		claude_mcp_cli: claudeMcpPins.cli.version,
		claude_mcp_embeddings: claudeMcpPins.embeddings.version,
		codex_mcp_cli: codexMcpPins.cli.version,
		codex_mcp_embeddings: codexMcpPins.embeddings.version,
	};
}

/**
 * Packages share one release version. The plugin manifests equal it for a stable
 * release. For a prerelease X.Y.Z-tag.N they all hold one stable version whose X.Y.Z
 * is numerically lower than the prerelease's X.Y.Z, so they keep pointing plugin
 * users at the latest stable release.
 */
export function versionsAreAligned(snapshot) {
	const entries = Object.entries(snapshot);
	const invalid = entries.filter(([, value]) => typeof value !== "string" || !SEMVER_RE.test(value));
	if (invalid.length > 0) {
		return {
			aligned: false,
			details: [
				"Invalid release version values detected:",
				...invalid.map(([key, value]) => `- ${key}: ${value}`),
			],
		};
	}
	const packageEntries = entries.filter(([key]) => !(key in PLUGIN_MANIFEST_KEYS));
	const releaseVersions = [...new Set(packageEntries.map(([, value]) => value))];
	if (releaseVersions.length > 1) {
		return {
			aligned: false,
			details: ["Version drift detected:", ...packageEntries.map(([key, value]) => `- ${key}: ${value}`)],
		};
	}
	const details = manifestPinProblems(
		releaseVersions[0],
		entries.filter(([key]) => key in PLUGIN_MANIFEST_KEYS),
	);
	return { aligned: details.length === 0, details };
}

function manifestPinProblems(releaseVersion, manifestEntries) {
	const line = ([key, value]) => `- ${PLUGIN_MANIFEST_KEYS[key]} (${key}): ${value}`;
	if (!isPrerelease(releaseVersion)) {
		const offending = manifestEntries.filter(([, value]) => value !== releaseVersion);
		if (offending.length === 0) return [];
		return [`Plugin manifest pins must equal the stable release ${releaseVersion}:`, ...offending.map(line)];
	}
	const base = releaseVersion.split("-")[0];
	const pins = [...new Set(manifestEntries.map(([, value]) => value))];
	const offending =
		pins.length > 1
			? manifestEntries
			: manifestEntries.filter(([, value]) => isPrerelease(value) || compareBase(value, base) >= 0);
	if (offending.length === 0) return [];
	return [
		`Plugin manifest pins must all hold one stable release below ${base} while packages are at ${releaseVersion}:`,
		...offending.map(line),
	];
}

/** The plugin manifest files a `set` of this version leaves unchanged. */
export function skippedPluginManifests(version) {
	return isPrerelease(version) ? [...PLUGIN_MANIFEST_FILES] : [];
}

export function setVersion(root, version, { dryRun = false } = {}) {
	validateSemver(version);
	const repoRoot = ensureManagedRepoRoot(root);

	const changed = [];
	const writes = new Map();

	setPackageVersion(repoRoot, "packages/core/package.json", version, writes, changed);
	setPackageVersion(repoRoot, "packages/embeddings/package.json", version, writes, changed);
	setPackageVersion(repoRoot, "packages/cli/package.json", version, writes, changed);
	setPackageVersion(repoRoot, "packages/opencode-plugin/package.json", version, writes, changed);
	setPackageVersion(repoRoot, "packages/mcp-server/package.json", version, writes, changed);
	setPackageVersion(repoRoot, "packages/viewer-server/package.json", version, writes, changed);
	setPackageVersion(repoRoot, "packages/pi-extension/package.json", version, writes, changed);

	const textUpdates = [
		{
			relativePath: "packages/core/src/index.ts",
			regex: CORE_VERSION_RE,
			missing: "Could not replace VERSION export in packages/core/src/index.ts",
		},
		{
			relativePath: "packages/core/src/index.test.ts",
			regex: CORE_TEST_VERSION_RE,
			missing: "Could not replace VERSION assertion in packages/core/src/index.test.ts",
		},
		{
			relativePath: "packages/cli/.opencode/plugins/codemem.js",
			regex: PLUGIN_PIN_RE,
			missing: "Could not replace PINNED_BACKEND_VERSION in packages/cli/.opencode/plugins/codemem.js",
		},
		{
			relativePath: "packages/opencode-plugin/.opencode/lib/runtime.js",
			regex: PLUGIN_PIN_RE,
			missing: "Could not replace PINNED_BACKEND_VERSION in packages/opencode-plugin/.opencode/lib/runtime.js",
		},
		{
			relativePath: "packages/opencode-plugin/gui/plugin.toml",
			regex: DESKTOP_VERSION_RE,
			missing: "Could not replace version in packages/opencode-plugin/gui/plugin.toml",
		},
	];

	for (const update of textUpdates) {
		const path = resolveManagedPath(repoRoot, update.relativePath);
		const current = readText(path);
		const next = replaceSingle(current, update.regex, version, update.missing);
		if (next !== current) {
			writes.set(path, next);
			changed.push(update.relativePath);
		}
	}

	if (skippedPluginManifests(version).length === 0) {
		setPluginManifestVersions(repoRoot, version, writes, changed);
	} else {
		// Still read them, so a malformed manifest fails before any file is written.
		readVersions(repoRoot);
	}

	if (!dryRun) {
		for (const [path, content] of writes) {
			writeText(path, content);
		}
	}

	return changed;
}

function setPluginManifestVersions(repoRoot, version, writes, changed) {
	const claudePluginPath = resolveManagedPath(repoRoot, "plugins/claude/.claude-plugin/plugin.json");
	const claudePluginText = readText(claudePluginPath);
	const claudePlugin = loadJson(claudePluginPath, "plugins/claude/.claude-plugin/plugin.json");
	const claudeMcpChanged = setMcpPackagePins(
		claudePlugin.mcpServers?.codemem,
		version,
		"plugins/claude/.claude-plugin/plugin.json MCP launcher",
	);
	if (claudePlugin.version !== version || claudeMcpChanged) {
		claudePlugin.version = version;
		writes.set(claudePluginPath, dumpJson(claudePlugin, detectJsonIndent(claudePluginText)));
		changed.push("plugins/claude/.claude-plugin/plugin.json");
	}

	const marketplacePath = resolveManagedPath(repoRoot, ".claude-plugin/marketplace.json");
	const marketplaceText = readText(marketplacePath);
	const marketplace = loadJson(marketplacePath, ".claude-plugin/marketplace.json");
	const metadata = expectObject(marketplace.metadata, ".claude-plugin/marketplace.json metadata");
	const plugins = expectArray(marketplace.plugins, ".claude-plugin/marketplace.json plugins");
	let codememEntries = 0;
	let marketplaceChanged = false;
	if (metadata.version !== version) {
		metadata.version = version;
		marketplaceChanged = true;
	}
	for (const plugin of plugins) {
		if (!plugin || Array.isArray(plugin) || typeof plugin !== "object" || plugin.name !== "codemem") {
			continue;
		}
		codememEntries += 1;
		if (plugin.version !== version) {
			plugin.version = version;
			marketplaceChanged = true;
		}
	}
	if (codememEntries === 0) {
		throw new Error(".claude-plugin/marketplace.json missing codemem plugin entry");
	}
	if (marketplaceChanged) {
		writes.set(marketplacePath, dumpJson(marketplace, detectJsonIndent(marketplaceText)));
		changed.push(".claude-plugin/marketplace.json");
	}

	const codexPluginPath = resolveManagedPath(repoRoot, "plugins/codex/.codex-plugin/plugin.json");
	const codexPluginText = readText(codexPluginPath);
	const codexPlugin = loadJson(codexPluginPath, "plugins/codex/.codex-plugin/plugin.json");
	if (codexPlugin.version !== version) {
		codexPlugin.version = version;
		writes.set(codexPluginPath, dumpJson(codexPlugin, detectJsonIndent(codexPluginText)));
		changed.push("plugins/codex/.codex-plugin/plugin.json");
	}

	const codexMcpPath = resolveManagedPath(repoRoot, "plugins/codex/.mcp.json");
	const codexMcpText = readText(codexMcpPath);
	const codexMcp = loadJson(codexMcpPath, "plugins/codex/.mcp.json");
	if (setMcpPackagePins(codexMcp.codemem, version, "plugins/codex/.mcp.json MCP launcher")) {
		writes.set(codexMcpPath, dumpJson(codexMcp, detectJsonIndent(codexMcpText)));
		changed.push("plugins/codex/.mcp.json");
	}
}

export function buildParserArgs(argv) {
	const args = [...argv];
	if (args[0] === "--") {
		args.shift();
	}
	const root = ensureManagedRepoRoot(process.cwd());
	const command = args[0];
	if (!command) {
		throw new Error("Usage: release-version.mjs <check|set> [version] [--dry-run]");
	}
	if (command === "check") {
		return { root, command };
	}
	if (command === "set") {
		const version = args[1];
		if (!version) {
			throw new Error("Usage: release-version.mjs set <version> [--dry-run]");
		}
		const dryRun = args.includes("--dry-run");
		return { root, command, version, dryRun };
	}
	throw new Error(`Unknown command: ${command}`);
}

export function main(argv = process.argv.slice(2), stdout = process.stdout, stderr = process.stderr) {
	try {
		const parsed = buildParserArgs(argv);
		if (parsed.command === "check") {
			const snapshot = readVersions(parsed.root);
			const result = versionsAreAligned(snapshot);
			if (result.aligned) {
				const pin = snapshot.claude_plugin_manifest;
				const stable = pin === snapshot.core_package ? "" : `; plugin manifests pin stable ${pin}`;
				stdout.write(`OK: release versions are aligned at ${snapshot.core_package}${stable}\n`);
				return 0;
			}
			for (const line of result.details) {
				stdout.write(`${line}\n`);
			}
			return 1;
		}

		const changed = setVersion(parsed.root, parsed.version, { dryRun: parsed.dryRun });
		if (changed.length > 0) {
			stdout.write(`${parsed.dryRun ? "would update" : "updated"} ${changed.length} file(s):\n`);
			for (const path of changed) {
				stdout.write(`- ${path}\n`);
			}
		} else {
			stdout.write("No version changes needed.\n");
		}
		const skipped = skippedPluginManifests(parsed.version);
		if (skipped.length > 0) {
			stdout.write(
				`${parsed.dryRun ? "would leave" : "left"} ${skipped.length} plugin manifest file(s) unchanged, because plugin installs from the default branch pin the latest stable release and ${parsed.version} is a prerelease:\n`,
			);
			for (const path of skipped) {
				stdout.write(`- ${path}\n`);
			}
		}
		if (parsed.dryRun) {
			stdout.write("Dry run complete; no files written.\n");
			return 0;
		}
		const result = versionsAreAligned(readVersions(parsed.root));
		if (result.aligned) {
			return 0;
		}
		for (const line of result.details) {
			stdout.write(`${line}\n`);
		}
		return 1;
	} catch (error) {
		stderr.write(`Error: ${error.message}\n`);
		return 2;
	}
}

if (import.meta.url === `file://${process.argv[1]}`) {
	process.exitCode = main();
}
