import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const packageRoot = process.cwd();
const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "codemem-opencode-plugin-packed-")));

function fail(message, result) {
	if (result) {
		if (result.stdout) process.stderr.write(result.stdout);
		if (result.stderr) process.stderr.write(result.stderr);
		if (result.error) process.stderr.write(`${result.error.stack ?? result.error.message}\n`);
	}
	throw new Error(message);
}

function run(command, args, cwd = packageRoot, env = process.env) {
	const result = spawnSync(command, args, {
		cwd,
		encoding: "utf8",
		env,
	});
	if (result.status !== 0) fail(`Command failed: ${command} ${args.join(" ")}`, result);
	return result;
}

function assert(condition, message) {
	if (!condition) throw new Error(message);
}

function linkLockedDependencies(workspaceRoot, installedPackageRoot) {
	const lockRoot = join(tempDir, "locked");
	const importer = join(lockRoot, "packages", "opencode-plugin");
	mkdirSync(importer, { recursive: true });
	for (const file of ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", ".npmrc"]) {
		copyFileSync(join(workspaceRoot, file), join(lockRoot, file));
	}
	const packedManifest = JSON.parse(readFileSync(join(installedPackageRoot, "package.json"), "utf8"));
	const sourceManifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
	// pnpm validates the full importer even for a production install. Pack rewrites
	// workspace: dev dependencies, so restore them only in the manifest used by pnpm.
	writeFileSync(
		join(importer, "package.json"),
		JSON.stringify({ ...packedManifest, devDependencies: sourceManifest.devDependencies }),
	);
	run("pnpm", [
		"--filter",
		sourceManifest.name,
		"install",
		"--prod",
		"--frozen-lockfile",
		"--ignore-scripts",
	], lockRoot);
	symlinkSync(join(importer, "node_modules"), join(installedPackageRoot, "node_modules"), "junction");
}

function installV1Host(version) {
	// The historical host and its platform binaries are pinned separately. npm must
	// never see the packed plugin or have a chance to resolve its dependency graph.
	const hostDir = join(tempDir, "v1-host");
	mkdirSync(hostDir);
	const npmEnv = { ...process.env, HOME: hostDir };
	run("npm", [
		"install",
		"--ignore-scripts",
		"--no-audit",
		"--no-fund",
		"--prefix",
		hostDir,
		"--cache",
		join(hostDir, "npm-cache"),
		`opencode-ai@${version}`,
	], hostDir, npmEnv);
	const hostPackage = join(hostDir, "node_modules", "opencode-ai");
	run(process.execPath, [join(hostPackage, "postinstall.mjs")], hostPackage, npmEnv);
	return join(hostDir, "node_modules", ".bin", "opencode");
}

async function stopHost(child) {
	if (child.exitCode !== null) return;
	const closed = once(child, "close");
	child.kill();
	const forceKill = setTimeout(() => child.kill("SIGKILL"), 5_000);
	try {
		await closed;
	} finally {
		clearTimeout(forceKill);
	}
}

async function exerciseV1Host(opencode, cwd, env, activationLog) {
	const child = spawn(opencode, ["serve", "--hostname", "127.0.0.1"], { cwd, env });
	let output = "";
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		output += chunk;
	});
	child.stderr.on("data", (chunk) => {
		output += chunk;
	});

	try {
		let baseURL;
		for (let attempt = 0; attempt < 100; attempt += 1) {
			if (child.exitCode !== null) break;
			baseURL = output.match(/server listening on (http:\/\/\S+)/)?.[1];
			if (baseURL) break;
			await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
		}
		if (!baseURL) return { activated: false, output };

		const probePaths = [
			"/global/health",
			"/config",
			"/provider",
			"/session",
			"/experimental/tool/ids",
		];
		const authorization = `Basic ${Buffer.from(`opencode:${env.OPENCODE_SERVER_PASSWORD}`).toString("base64")}`;
		for (const path of probePaths) {
			try {
				await fetch(`${baseURL}${path}`, { headers: { Authorization: authorization } });
			} catch {
				// Continue probing until the server has initialized the plugin runtime.
			}
			if (existsSync(activationLog)) break;
		}
		const activationDeadline = Date.now() + 15_000;
		while (!existsSync(activationLog) && Date.now() < activationDeadline) {
			await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
		}
		return { activated: existsSync(activationLog), output };
	} finally {
		await stopHost(child);
	}
}

try {
	const packedTarball = run("pnpm", ["pack", "--pack-destination", tempDir]).stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.at(-1);

	assert(Boolean(packedTarball), "pnpm pack did not report a tarball path");
	assert(existsSync(packedTarball), `Packed tarball not found: ${packedTarball}`);

	const tarListing = run("tar", ["-tf", packedTarball]).stdout;
	assert(tarListing.includes("package/index.js"), "Packed artifact is missing index.js");
	assert(tarListing.includes("package/index.d.ts"), "Packed artifact is missing index.d.ts");
	assert(tarListing.includes("package/rpc.js"), "Packed artifact is missing rpc.js");
	assert(tarListing.includes("package/rpc.d.ts"), "Packed artifact is missing rpc.d.ts");
	assert(tarListing.includes("package/tui.js"), "Packed artifact is missing tui.js");
	assert(tarListing.includes("package/tui.d.ts"), "Packed artifact is missing tui.d.ts");
	assert(
		tarListing.includes("package/.opencode/plugins/codemem.js"),
		"Packed artifact is missing .opencode/plugins/codemem.js",
	);
	assert(
		tarListing.includes("package/.opencode/lib/runtime.js"),
		"Packed artifact is missing .opencode/lib/runtime.js",
	);
	assert(
		tarListing.includes("package/.opencode/lib/opencode-v2-adapter.js"),
		"Packed artifact is missing .opencode/lib/opencode-v2-adapter.js",
	);
	assert(
		tarListing.includes("package/.opencode/lib/host-contract.js"),
		"Packed artifact is missing .opencode/lib/host-contract.js",
	);
	assert(
		tarListing.includes("package/.opencode/lib/compat.js"),
		"Packed artifact is missing .opencode/lib/compat.js",
	);
	assert(
		tarListing.includes("package/.opencode/lib/raw-event-spool.js"),
		"Packed artifact is missing .opencode/lib/raw-event-spool.js",
	);
	assert(
		tarListing.includes("package/.opencode/lib/private-text.mjs"),
		"Packed artifact is missing .opencode/lib/private-text.mjs",
	);
	assert(
		tarListing.includes("package/.opencode/package.json"),
		"Packed artifact is missing .opencode/package.json",
	);

	const workspaceRoot = join(packageRoot, "..", "..");
	const installDir = join(tempDir, "install");
	const installedPackageRoot = join(installDir, "node_modules", "@codemem", "opencode-plugin");
	mkdirSync(installedPackageRoot, { recursive: true });
	writeFileSync(join(installDir, "package.json"), '{"private":true,"type":"module"}\n');
	run("tar", ["-xf", packedTarball, "--strip-components=1", "-C", installedPackageRoot]);
	linkLockedDependencies(workspaceRoot, installedPackageRoot);
	assert(existsSync(installedPackageRoot), "Installed artifact is missing @codemem/opencode-plugin");
	assert(existsSync(join(installedPackageRoot, "index.js")), "Installed artifact is missing index.js");
	assert(
		existsSync(join(installedPackageRoot, "index.d.ts")),
		"Installed artifact is missing index.d.ts",
	);
	assert(existsSync(join(installedPackageRoot, "rpc.js")), "Installed artifact is missing rpc.js");
	assert(existsSync(join(installedPackageRoot, "tui.js")), "Installed artifact is missing tui.js");
	assert(
		existsSync(join(installedPackageRoot, ".opencode", "plugins", "codemem.js")),
		"Installed artifact is missing .opencode/plugins/codemem.js",
	);
	assert(
		existsSync(join(installedPackageRoot, ".opencode", "lib", "runtime.js")),
		"Installed artifact is missing .opencode/lib/runtime.js",
	);
	assert(
		existsSync(join(installedPackageRoot, ".opencode", "lib", "opencode-v2-adapter.js")),
		"Installed artifact is missing .opencode/lib/opencode-v2-adapter.js",
	);
	assert(
		existsSync(join(installedPackageRoot, ".opencode", "lib", "host-contract.js")),
		"Installed artifact is missing .opencode/lib/host-contract.js",
	);
	assert(
		existsSync(join(installedPackageRoot, ".opencode", "lib", "raw-event-spool.js")),
		"Installed artifact is missing .opencode/lib/raw-event-spool.js",
	);

	const packageJson = JSON.parse(readFileSync(join(installedPackageRoot, "package.json"), "utf8"));
	assert(packageJson.name === "@codemem/opencode-plugin", "Installed package name mismatch");
	assert(packageJson.types === "./index.d.ts", "Installed package is missing its type entrypoint");
	const typeConsumer = join(installDir, "consumer.ts");
	writeFileSync(
		typeConsumer,
		'import plugin from "@codemem/opencode-plugin";\nimport rpc from "@codemem/opencode-plugin/tui";\nimport { CodememNotifications } from "@codemem/opencode-plugin/rpc";\nplugin.setup({ directory: "/tmp" });\nvoid plugin.server;\nvoid rpc.setup;\nvoid CodememNotifications.id;\n',
	);
	run("pnpm", [
		"exec",
		"tsc",
		"--ignoreConfig",
		"--noEmit",
		"--strict",
		"--module",
		"NodeNext",
		"--moduleResolution",
		"NodeNext",
		"--target",
		"ES2022",
		"--typeRoots",
		join(packageRoot, "node_modules", "@types"),
		"--types",
		"node",
		typeConsumer,
	]);

	const v2Home = join(tempDir, "v2-home");
	mkdirSync(v2Home, { recursive: true });
	const builtCli = join(packageRoot, "..", "cli", "dist", "index.js");
	assert(existsSync(builtCli), `Built local CLI not found: ${builtCli}`);
	const v2Env = {
		...process.env,
		HOME: v2Home,
		CODEMEM_BACKEND_UPDATE_POLICY: "off",
		CODEMEM_DB: "",
		CODEMEM_RUNNER: "node",
		CODEMEM_RUNNER_FROM: builtCli,
		CODEMEM_VIEWER: "1",
		CODEMEM_VIEWER_AUTO: "0",
		CODEMEM_VIEWER_AUTO_STOP: "0",
	};
	const installedV2Adapter = pathToFileURL(
		join(installedPackageRoot, ".opencode", "lib", "opencode-v2-adapter.js"),
	).href;
	const packedEntrypoint = pathToFileURL(join(installedPackageRoot, "index.js")).href;
	const packedTuiEntrypoint = pathToFileURL(join(installedPackageRoot, "tui.js")).href;
	const consumerProbe = join(installDir, "packed-v2-adapter-probe.mjs");
	copyFileSync(join(packageRoot, "scripts", "packed-v2-adapter-probe.mjs"), consumerProbe);
	run(
		process.execPath,
		[consumerProbe, packedEntrypoint, installedV2Adapter, packedTuiEntrypoint],
		installDir,
		v2Env,
	);

	const pinnedOpenCodeV1Version = "1.18.30";
	const opencodeV1 = installV1Host(pinnedOpenCodeV1Version);
	const v1ConfigPath = join(installDir, "opencode.json");
	const installedEntrypoint = pathToFileURL(join(installedPackageRoot, "index.js")).href;
	writeFileSync(v1ConfigPath, `${JSON.stringify({ plugin: [installedEntrypoint] }, null, 2)}\n`);
	const v1Home = join(tempDir, "v1-home");
	const v1ActivationLog = join(tempDir, "v1-activation.log");
	mkdirSync(v1Home, { recursive: true });
	const v1Env = {
		...process.env,
		HOME: v1Home,
		XDG_CONFIG_HOME: join(v1Home, ".config"),
		CODEMEM_VIEWER: "0",
		CODEMEM_RAW_EVENTS: "0",
		CODEMEM_PLUGIN_LOG: v1ActivationLog,
		CODEMEM_BACKEND_UPDATE_POLICY: "off",
		OPENCODE_SERVER_PASSWORD: randomBytes(32).toString("base64url"),
	};
	delete v1Env.OPENCODE_CONFIG;
	delete v1Env.OPENCODE_CONFIG_DIR;
	const v1Version = run(opencodeV1, ["--version"], installDir, v1Env).stdout.trim();
	assert(v1Version === pinnedOpenCodeV1Version, `Unexpected OpenCode 1 host version: ${v1Version}`);
	const v1Host = await exerciseV1Host(opencodeV1, installDir, v1Env, v1ActivationLog);
	assert(
		v1Host.activated &&
			readFileSync(v1ActivationLog, "utf8").includes("plugin initialized"),
		`Pinned OpenCode 1 host did not invoke server() on the installed dual plugin\n${v1Host.output}`,
	);
	const checkoutV1Home = join(tempDir, "checkout-v1-home");
	const checkoutV1ActivationLog = join(tempDir, "checkout-v1-activation.log");
	mkdirSync(checkoutV1Home, { recursive: true });
	const checkoutV1Host = await exerciseV1Host(
		opencodeV1,
		join(packageRoot, "..", ".."),
		{
			...v1Env,
			HOME: checkoutV1Home,
			XDG_CONFIG_HOME: join(checkoutV1Home, ".config"),
			CODEMEM_PLUGIN_LOG: checkoutV1ActivationLog,
		},
		checkoutV1ActivationLog,
	);
	assert(
		checkoutV1Host.activated &&
			readFileSync(checkoutV1ActivationLog, "utf8").includes("plugin initialized"),
		`Pinned OpenCode 1 host did not activate the checkout dual plugin\n${checkoutV1Host.output}`,
	);
	assert(
		!checkoutV1Host.output.toLowerCase().includes("failed to load plugin"),
		`Pinned OpenCode 1 host rejected a checkout-local plugin\n${checkoutV1Host.output}`,
	);

	const brokenPluginRoot = join(tempDir, "broken-plugin");
	cpSync(installedPackageRoot, brokenPluginRoot, { recursive: true });
	writeFileSync(join(brokenPluginRoot, "index.js"), 'throw new Error("SABOTAGE_PLUGIN_LOAD");\n');
	writeFileSync(
		v1ConfigPath,
		`${JSON.stringify({ plugin: [pathToFileURL(join(brokenPluginRoot, "index.js")).href] }, null, 2)}\n`,
	);
	const brokenActivationLog = join(tempDir, "broken-v1-activation.log");
	const brokenHost = await exerciseV1Host(
		opencodeV1,
		installDir,
		{ ...v1Env, CODEMEM_PLUGIN_LOG: brokenActivationLog },
		brokenActivationLog,
	);
	assert(
		!brokenHost.activated && !existsSync(brokenActivationLog),
		`OpenCode 1 activation check did not reject a sabotaged plugin entrypoint\nactivated=${brokenHost.activated}\nlog=${existsSync(brokenActivationLog) ? readFileSync(brokenActivationLog, "utf8") : "<missing>"}\n${brokenHost.output}`,
	);

	const checkoutPluginUrl = pathToFileURL(join(packageRoot, ".opencode", "plugins", "codemem.js")).href;
	const duplicateHome = join(tempDir, "duplicate-home");
	mkdirSync(duplicateHome, { recursive: true });
	const duplicateEnv = {
		PATH: process.env.PATH ?? "",
		HOME: duplicateHome,
		XDG_CONFIG_HOME: join(duplicateHome, ".config"),
		CODEMEM_VIEWER: "0",
		CODEMEM_RAW_EVENTS: "0",
	};
	for (const name of ["TMPDIR", "LANG", "LC_ALL", "SYSTEMROOT", "COMSPEC", "PATHEXT"]) {
		if (process.env[name]) duplicateEnv[name] = process.env[name];
	}
	run(process.execPath, [
		"--input-type=module",
		"-e",
		"const checkoutPluginUrl = process.argv[1]; const installed = await import('@codemem/opencode-plugin'); const checkout = await import(checkoutPluginUrl); const firstLogs = []; const secondLogs = []; const context = { project: { name: 'packed-duplicate' }, directory: process.cwd(), worktree: process.cwd() }; const first = await installed.default.server({ ...context, client: { app: { log: async ({ body }) => firstLogs.push(body) }, tui: {} } }); const second = await checkout.default({ ...context, client: { app: { log: async ({ body }) => secondLogs.push(body) }, tui: {} } }); if (typeof first.event !== 'function') throw new Error('configured installed plugin did not activate'); if (Object.keys(second).length !== 0) throw new Error('checkout-local duplicate activated hooks'); if (!secondLogs.some((entry) => entry?.message === 'codemem duplicate plugin registration skipped')) throw new Error('checkout-local duplicate did not report the skip'); await first.dispose?.();",
		checkoutPluginUrl,
	], installDir, duplicateEnv);
} finally {
	rmSync(tempDir, { recursive: true, force: true });
}
