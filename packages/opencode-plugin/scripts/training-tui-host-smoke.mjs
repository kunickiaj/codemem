// Run with Node 24 and Python 3. Only aggregate evidence leaves the scratch fixture.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stripVTControlCharacters } from "node:util";
import {
	freePort,
	providerConfig,
	sleep,
	spawnTracked,
	startProvider,
	stopChild,
} from "./lib/scripted-host.mjs";

const actions = new Map([
	["helpful", { label: "Helpful", rating: "useful" }],
	["irrelevant", { label: "Not helpful", rating: "irrelevant" }],
	["correct", { label: "Add correction", rating: "wrong", correction: "privateFixtureNote" }],
	["skip", { label: "Skip", rating: null }],
	["manual", { mode: "on_demand" }],
	["ordinary", { mode: "active", label: "Skip" }],
	["priority", { mode: "active", label: "Skip" }],
]);
const action = process.argv[2];
const controlSample = 75;
if (!action || action === "cadence") {
	for (const [name, scenario] of actions) {
		if (action === "cadence" && !scenario.mode) continue;
		// Active samples one ordinary bucket in sixteen. Validate that card too,
		// then get a new turn until we have actually observed a quiet one.
		for (let trial = 0; trial < 6; trial++) {
			const run = spawnSync(process.execPath, [import.meta.filename, name], { stdio: "inherit" });
			if (run.status === 0) break;
			if (name !== "ordinary" || run.status !== controlSample || trial === 5) process.exit(1);
		}
	}
	process.exit(0);
}
const choice = actions.get(action);
if (!choice) throw Error("Unknown TUI scenario");
const mode = choice.mode ?? "intensive";
const modeLabel = { intensive: "Intensive", on_demand: "On demand", active: "Active" }[mode];

const pkg = resolve(import.meta.dirname, "..");
const cli = join(pkg, "../cli");
const host = join(pkg, "node_modules/@opencode/cli/bin/opencode.exe");
const scratch = mkdtempSync(join(tmpdir(), "cm-tui-"));
const root = realpathSync(scratch);
const cwd = join(root, "quasar");
const home = join(root, "home");
const children = new Set();
const result = { action, requests: 0, injected: 0 };
const markers = ["infrared", "ultraviolet"];
const injected = new Set();
const port = await freePort();
const env = {
	PATH: `${root}:${dirname(process.execPath)}:/usr/bin:/bin`,
	HOME: home,
	TMPDIR: root,
	LANG: "en_US.UTF-8",
	TERM: "xterm-256color",
	XDG_CONFIG_HOME: join(home, ".config"),
	XDG_DATA_HOME: join(home, ".local/share"),
	XDG_STATE_HOME: join(home, ".local/state"),
	XDG_CACHE_HOME: join(home, ".cache"),
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	CODEMEM_DB: join(root, "test.sqlite"),
	CODEMEM_CONFIG: join(root, "config.json"),
	CODEMEM_EMBEDDING_DISABLED: "1",
	CODEMEM_BACKEND_UPDATE_POLICY: "off",
	CODEMEM_INJECT_LIMIT: "1",
	CODEMEM_VIEWER_STATIC_DIR: join(pkg, "../ui/static"),
	CODEMEM_VIEWER_PORT: String(port),
	CODEMEM_VIEWER_HOST: "127.0.0.1",
	CODEMEM_VIEWER_AUTO: "0",
	CODEMEM_VIEWER_AUTO_STOP: "0",
	CODEMEM_RUNNER: join(root, "codemem"),
	CODEMEM_PLUGIN_LOG: join(root, "plugin.log"),
	OPENCODE_DISABLE_AUTOUPDATE: "true",
	OPENCODE_DISABLE_MODELS_FETCH: "true",
	HTTP_PROXY: "http://127.0.0.1:1",
	HTTPS_PROXY: "http://127.0.0.1:1",
	NO_PROXY: "localhost,127.0.0.1",
};

function fixture(baseURL) {
	mkdirSync(home);
	// Empty synthetic checkout, without running any Git writes.
	for (const dir of ["objects", "refs/heads"])
		mkdirSync(join(cwd, ".git", dir), { recursive: true });
	writeFileSync(join(cwd, ".git/HEAD"), "ref: refs/heads/main\n");
	writeFileSync(join(cwd, ".git/config"), "[core]\n\tbare = false\n");
	writeFileSync(
		join(cwd, "opencode.json"),
		JSON.stringify({ ...providerConfig(baseURL), plugin: [pkg] }),
	);
	writeFileSync(env.CODEMEM_CONFIG, "{}");
	const tsx = join(cli, "node_modules/.bin/tsx");
	writeFileSync(
		env.CODEMEM_RUNNER,
		`#!/bin/sh\nexec "${tsx}" --conditions source "${cli}/src/index.ts" "$@"\n`,
		{ mode: 0o700 },
	);
	const seed = `
		import { MemoryStore } from "${pkg}/../core/src/store.ts";
		import { beginTurnFeedback } from "${pkg}/../core/src/learning-turn-feedback.ts";
		const store = new MemoryStore(process.env.CODEMEM_DB);
		const feedback = beginTurnFeedback(store, "local-training");
		const pref = feedback.preferences();
		if (pref.enabled || feedback.preferences({binding:pref.binding,enabled:true,mode:"${mode}"})?.mode !== "${mode}") throw Error();
		const id = store.getOrCreateSessionForOpencodeSession({opencodeSessionId:"fixture",project:"quasar"});
		if (${!choice.mode}) store.remember(id,"decision","Quasar validation","Use the ${markers[1]} wrapper for quasar validation.",0.95);
		store.remember(id,"decision","Nebula diagnostics","Use the ${markers[0]} console for nebula diagnostics.",0.95);
		store.close();
	`;
	writeFileSync(join(root, "seed.mts"), seed);
	const seeded = spawnSync(tsx, ["--conditions", "source", join(root, "seed.mts")], {
		cwd,
		env,
		timeout: 20000,
	});
	result.seeded = seeded.status === 0;
	if (!result.seeded) throw Error();
}

async function until(test, timeout = 10000) {
	const end = performance.now() + timeout;
	while (performance.now() < end) {
		if (await test()) return true;
		await sleep(50);
	}
	return false;
}

async function viewer() {
	const observer = join(root, "observe.mjs");
	writeFileSync(
		observer,
		`
		import {subscribe} from "node:diagnostics_channel";
		import {appendFileSync} from "node:fs";
		let packLease;
		subscribe("http.server.response.finish", ({request,response}) => {
			const flags = ["checkout-lease","message","supplied","pack"].filter(name=>request.headers["x-codemem-"+name]);
			const lease = request.headers["x-codemem-checkout-lease"];
			if (flags.includes("message")) packLease = lease;
			if (flags.includes("supplied") && lease && lease===packLease) flags.push("sameLease");
			if (flags.includes("message") || flags.includes("supplied")) {
				if (request.headers.origin || request.headers["sec-fetch-site"]) flags.push("browserHeaders");
				if (request.headers["content-type"]!=="application/json") flags.push("nonJson");
				if (!lease) flags.push(flags.includes("message") ? "packWithoutLease" : "deliveryWithoutLease");
			}
			if (response.statusCode >= 400) flags.push("failed");
			appendFileSync(process.env.TMPDIR+"/counts",JSON.stringify(flags)+"\\n");
		});
	`,
	);
	const tracked = spawnTracked(
		children,
		env.CODEMEM_RUNNER,
		[
			"serve",
			"start",
			"--foreground",
			"--host",
			"127.0.0.1",
			"--port",
			String(port),
			"--db-path",
			env.CODEMEM_DB,
		],
		{ cwd, env: { ...env, CODEMEM_PLUGIN_IGNORE: "1", NODE_OPTIONS: `--import=${observer}` } },
	);
	result.viewer = await until(async () => {
		if (tracked.child.exitCode !== null) {
			result.viewerExit = tracked.child.exitCode;
			result.portBusy = tracked.output().includes("EADDRINUSE");
			throw Error();
		}
		const response = await fetch(`http://127.0.0.1:${port}/api/prompt-pack-profile`).catch(
			() => null,
		);
		if (!response) return false;
		result.profileStatus = response.status;
		await response.body?.cancel();
		return response.ok && response.headers.has("X-Codemem-Registration");
	}, 20000);
	if (!result.viewer) throw Error();
}

// The relay and standalone host share one disposable process group.
const relay = `
import fcntl, os, pty, select, signal, struct, subprocess, sys, termios
m,s = pty.openpty()
fcntl.ioctl(s,termios.TIOCSWINSZ,struct.pack("HHHH",50,170,0,0))
p = subprocess.Popen(sys.argv[1:],stdin=s,stdout=s,stderr=s)
os.close(s)
def redraw(*_):
    rows, cols, _, _ = struct.unpack("HHHH", fcntl.ioctl(m, termios.TIOCGWINSZ, bytes(8)))
    fcntl.ioctl(m, termios.TIOCSWINSZ, struct.pack("HHHH", rows + 1, cols, 0, 0))
    p.send_signal(signal.SIGWINCH)
signal.signal(signal.SIGUSR1, redraw)
while p.poll() is None:
    for fd in select.select([0,m],[],[])[0]:
        data = os.read(fd,65536)
        if not data: sys.exit()
        os.write(m if fd == 0 else 1,data)
`;

async function exercise() {
	const tty = spawnTracked(children, "/usr/bin/python3", ["-c", relay, host, "--standalone"], {
		cwd,
		env,
	});
	const send = (text) => tty.child.stdin.write(text);
	const text = (from = 0) => stripVTControlCharacters(tty.output().slice(from));
	const visible = (label, from = 0) =>
		text(from).replace(/\s+/g, "").includes(label.replace(/\s+/g, ""));
	result.ready = await until(() => /smoke-model|smoke model/i.test(text()), 15000);
	if (!result.ready) throw Error();
	result.premature = visible("Private feedback");
	// Only an explicit task listing allows automatic recall to fall back to recent items.
	const query = action === "priority" ? "List my tasks" : "Explain nebula diagnostics";
	send(query);
	if (!(await until(() => visible(query), 3000))) throw Error();
	send("\r");
	if (!(await until(() => visible("done") && result.injected === 1, 10000))) throw Error();
	result.firstCard = await until(() => visible("Private feedback"), 5000);
	const marker = markers[0];
	counts();
	if (result.local_training_attempts !== 1 || !injected.has(marker) || result.handedOff !== 1)
		throw Error();
	const expected = expectedSample();
	result.autoSampled = result.sampled;
	if (result.firstCard !== Boolean(expected) || result.sampleReason !== expected) throw Error();
	if (!result.firstCard) {
		await manualReview({ tty, send, visible, marker });
		return;
	}
	result.card = await until(() => visible("Private feedback") && visible("[Skip]"), 10000);
	counts();
	result.autoSampled = result.sampled;
	result.autoExcerpt = visible(marker) && injected.has(marker);
	result.buttons = ["Helpful", "Not helpful", "Add correction", "Skip"].filter((label) =>
		visible(`[${label}]`),
	).length;
	await manualReview({ tty, send, visible, marker });
}

function expectedSample() {
	if (mode === "on_demand") return null;
	if (mode === "intensive") return "all";
	if (action === "priority") return "priority";
	return result.controlBucket ? "control" : null;
}

// OpenTUI positions runs with absolute cursor addresses. Click inside the
// rendered label rather than assuming a particular height for the composer.
function clickAction(output, send) {
	const runs = output.split(/\x1b\[(\d+);(\d+)H/);
	// The renderer can start a new run after a space in "Not helpful".
	const prefix = `[${choice.label.split(" ")[0]}`;
	for (let i = runs.length - 1; i >= 3; i -= 3) {
		const line = stripVTControlCharacters(runs[i]);
		const offset = line.indexOf(prefix);
		if (offset < 0) continue;
		const x = Number(runs[i - 1]) + offset + 3;
		const y = Number(runs[i - 2]);
		send(`\x1b[<0;${x};${y}M\x1b[<0;${x};${y}m`);
		return true;
	}
	return false;
}

function ratings() {
	using db = new DatabaseSync(env.CODEMEM_DB, { readOnly: true });
	return db.prepare(`SELECT rating,correction FROM local_training_feedback
		WHERE rating IS NOT NULL OR correction IS NOT NULL`).all();
}

function privateNoteOnly() {
	using db = new DatabaseSync(env.CODEMEM_DB, { readOnly: true });
	return !db.prepare(`SELECT 1 FROM replication_ops WHERE instr(payload_json,?)
		UNION ALL SELECT 1 FROM memory_items WHERE instr(body_text,?)`).get(
		choice.correction, choice.correction,
	);
}

async function choose({ tty, send, visible }) {
	const before = tty.output().length;
	send("draftXYZ");
	result.typing = await until(() => visible("draftXYZ", before), 3000);
	if (!result.typing || ratings().length) throw Error();
	if (!result.firstCard) return;
	result.clicked = clickAction(tty.output(), send);
	if (!result.clicked) throw Error();
	if (choice.correction) {
		result.dialog = await until(() => visible("Correct this context privately", before), 3000);
		if (!result.dialog) throw Error();
		send(choice.correction);
		if (!(await until(() => visible(choice.correction, before), 3000))) throw Error();
		send("\r");
	}
	if (!choice.rating) return;
	result.saved = await until(() => {
		const rows = ratings();
		return rows.length === 1 && rows[0].rating === choice.rating &&
			rows[0].correction === (choice.correction ?? null);
	}, 5000);
	if (!result.saved) throw Error();
	if (choice.correction) {
		result.private = privateNoteOnly();
		if (!result.private) throw Error();
	}
}

async function manualReview({ tty, send, visible, marker }) {
	const baseline = result.requests;
	await choose({ tty, send, visible });
	// A redraw after the click must include both the original text and new input.
	const after = tty.output().length;
	send("123");
	if (!(await until(() => visible("123", after), 3000))) throw Error();
	const redraw = tty.output().length;
	tty.child.kill("SIGUSR1");
	result.draft = await until(() => visible("draftXYZ123", redraw), 3000);
	result.dismissed = !visible("Private feedback", redraw);
	if (!result.draft || !result.dismissed) throw Error();
	const before = tty.output().length;
	send("\x15");
	send("/codemem-review");
	result.command = await until(() => visible("Review Codemem context", before), 3000);
	const start = tty.output().length;
	if (result.command) send("\r");
	result.review = await until(() => visible("Review context", start), 4000);
	result.mode = await until(() => visible(`Change mode · ${modeLabel}`, start), 3000);
	await until(() => visible("If Codemem missed something", start) || visible("Supplied by Codemem", start), 3000);
	result.empty = visible("No reviewable context", start);
	result.missing = visible("If Codemem missed something", start);
	if (result.missing) send("j");
	if (choice.rating && !(await until(() => visible("Undo", start), 3000))) throw Error();
	const ratedItem = tty.output().length;
	tty.child.kill("SIGUSR1");
	result.item = await until(
		() => visible("Supplied by Codemem", ratedItem) && visible(marker, ratedItem),
		3000,
	);
	result.undoVisible = visible("Undo", ratedItem);
	if (!result.item || result.undoVisible !== Boolean(choice.rating)) throw Error();
	if (choice.rating) {
		send("z");
		result.undone = await until(() => ratings().length === 0, 5000);
		if (!result.undone) throw Error();
	} else {
		if (ratings().length) throw Error();
		if (result.firstCard) result.skipped = true;
		else result.manualOnly = !visible("Private feedback");
	}
	result.extra = result.requests - baseline;
}

function counts() {
	const flags = readFileSync(join(root, "counts"), "utf8")
		.trim()
		.split("\n")
		.flatMap((line) => JSON.parse(line));
	for (const key of new Set(flags)) result[key] = flags.filter((flag) => flag === key).length;
	const db = new DatabaseSync(env.CODEMEM_DB, { readOnly: true });
	for (const table of [
		"retrieval_attempts",
		"local_training_attempts",
		"local_training_sources",
		"local_training_feedback",
	]) {
		result[table] = db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
	}
	result.sampled = db
		.prepare("SELECT count(sample_json) AS n FROM local_training_attempts")
		.get().n;
	const attempt = db.prepare(`SELECT substr(turn_key,1,1)='0' AS control,
		json_extract(sample_json,'$.reason') AS reason,
		json_extract(sample_json,'$.uncertain') AS uncertain FROM local_training_attempts`).get();
	result.controlBucket = Boolean(attempt?.control);
	result.sampleReason = attempt?.reason ?? null;
	result.uncertain = Boolean(attempt?.uncertain);
	result.rated = db.prepare("SELECT count(rating) AS n FROM local_training_feedback").get().n;
	result.handedOff = db
		.prepare("SELECT count(*) AS n FROM retrieval_attempts WHERE delivery_status='handed_off'")
		.get().n;
	result.eligible = db
		.prepare(
			"SELECT count(*) AS n FROM retrieval_attempts WHERE source='opencode' AND trigger='automatic' AND surface='prompt_pack' AND experiment_id IS NULL AND retrieval_status='succeeded' AND request_id IS NOT NULL AND source_session_id IS NOT NULL",
		)
		.get().n;
	db.close();
}

const provider = await startProvider({});
provider.server.on("request", (request) => {
	result.requests++;
	let raw = "";
	request.on("data", (chunk) => {
		raw += chunk;
	});
	request.on("end", () => {
		if (choice.correction && raw.includes(choice.correction)) result.noteInRequest = true;
		if (!raw.includes("[codemem context]")) return;
		const present = markers.filter((marker) => raw.includes(marker));
		if (present.length) result.injected++;
		for (const marker of present) injected.add(marker);
	});
});
try {
	fixture(provider.baseURL);
	await viewer();
	await exercise();
	counts();
	const cadence = result.firstCard
		? result.autoSampled === 1 && result.card && result.autoExcerpt && result.buttons === 4
		: result.manualOnly && !result.sampled;
	const manual = result.typing && result.command && result.review && result.item && result.mode;
	if (!cadence || !manual || result.premature || result.extra || result.rated || result.noteInRequest ||
		result.requests !== 2 || result.uncertain !== (action === "priority"))
		process.exitCode = 1;
	else if (action === "ordinary" && result.controlBucket) process.exitCode = controlSample;
} catch {
	process.exitCode = 1;
} finally {
	await Promise.all([...children].map(stopChild));
	provider.server.close();
	console.log(JSON.stringify(result));
	// The host runs in its own terminal session and can log once more as it exits.
	rmSync(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
