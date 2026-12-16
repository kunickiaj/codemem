import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { expandHome, identityTarget, resolveDbPath, viewerBaseUrl } from "./user-prompt-hook.mjs";

const MAX_ENTRY_BYTES = 1_048_576;
const MAX_ENTRIES = 256;
const ENTRY = /^([a-f0-9]{64})-\d+-[a-f0-9-]{36}\.json$/;

function spoolDirectory(env) {
	return expandHome("~/.codemem/claude-raw-event-spool", env);
}

export function rawEventTarget({ cwd }, env) {
	const base = typeof cwd === "string" && cwd.trim() ? cwd : process.cwd();
	return { db_path: resolveDbPath(base, env), identity_target: identityTarget(base, env) };
}

function targetKey(envelope, env) {
	return createHash("sha256")
		.update(JSON.stringify([viewerBaseUrl(env), rawEventTarget(envelope, env)]))
		.digest("hex");
}

export function removeSpooledEnvelope(path) {
	if (!path) return;
	try {
		unlinkSync(path);
	} catch {
		// Delivery can be retried with the same event ID.
	}
}

function listSpool(directory) {
	const details = lstatSync(directory);
	if (!details.isDirectory() || (process.platform !== "win32" && (details.mode & 0o077) !== 0))
		throw new Error("Claude capture spool requires a private directory");
	return readdirSync(directory);
}

function writeSynced(path, body) {
	const fd = openSync(path, "wx", 0o600);
	try {
		writeFileSync(fd, body, "utf8");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function syncDirectory(path) {
	let fd;
	try {
		fd = openSync(path, "r");
		fsyncSync(fd);
	} catch (error) {
		if (process.platform !== "win32" || !["EINVAL", "ENOTSUP", "EPERM"].includes(error?.code))
			throw error;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function syncSpoolPath(directory, firstCreated) {
	const boundary = firstCreated ? dirname(firstCreated) : directory;
	for (let path = directory; ; path = dirname(path)) {
		syncDirectory(path);
		if (path === boundary) return;
	}
}

export function spoolRawEnvelope(envelope, body, env) {
	if (Buffer.byteLength(body) > MAX_ENTRY_BYTES) return null;
	const directory = spoolDirectory(env);
	const name = `${targetKey(envelope, env)}-${Date.now()}-${randomUUID()}.json`;
	const temporaryPath = join(directory, `pending-${name}`);
	try {
		const firstCreated = mkdirSync(directory, { recursive: true, mode: 0o700 });
		if (listSpool(directory).length >= MAX_ENTRIES) return null;
		writeSynced(temporaryPath, body);
		const path = join(directory, name);
		renameSync(temporaryPath, path);
		syncSpoolPath(directory, firstCreated);
		return path;
	} catch {
		removeSpooledEnvelope(temporaryPath);
		return null;
	}
}

export async function drainRawEnvelope(envelope, env, post) {
	const directory = spoolDirectory(env);
	const key = targetKey(envelope, env);
	let names;
	try {
		names = listSpool(directory).sort();
	} catch {
		return;
	}
	for (const name of names) {
		if (ENTRY.exec(name)?.[1] !== key) continue;
		const path = join(directory, name);
		let body;
		try {
			const details = lstatSync(path);
			if (!details.isFile() || details.size > MAX_ENTRY_BYTES) continue;
			body = readFileSync(path, "utf8");
			if (targetKey(JSON.parse(body), env) !== key) continue;
		} catch {
			continue;
		}
		const result = await post(body);
		if (result === true) removeSpooledEnvelope(path);
		if (result === "rejected") {
			try {
				renameSync(path, join(directory, `rejected-${name}`));
			} catch {
				// Another hook may already have moved or delivered the entry.
			}
		}
		return;
	}
}
