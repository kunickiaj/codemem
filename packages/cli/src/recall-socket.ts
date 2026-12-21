import { chmodSync, lstatSync, mkdtempSync, realpathSync, rmdirSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";

type Release = (session: string, attempt: string, digest: string) => string | undefined;

function privateDirectory() {
	// Keep the path short enough for Darwin's sockaddr_un. Ignore project-controlled TMPDIR.
	const root = realpathSync("/tmp");
	const parent = lstatSync(root);
	if (
		Buffer.byteLength(root) > 75 ||
		parent.uid !== 0 ||
		!(parent.mode & 0o1000) ||
		!parent.isDirectory()
	) {
		throw new Error("Unavailable private runtime directory");
	}
	return mkdtempSync(join(root, "cm-recall-"));
}

function privatePath(directory: string, path: string) {
	const uid = process.geteuid?.();
	const dir = lstatSync(directory);
	const socket = lstatSync(path);
	return (
		dir.isDirectory() &&
		dir.uid === uid &&
		(dir.mode & 0o777) === 0o700 &&
		socket.isSocket() &&
		socket.uid === uid &&
		(socket.mode & 0o777) === 0o600
	);
}

function answer(bytes: Buffer, release: Release) {
	const fields: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	if (!Array.isArray(fields) || fields.length !== 3) return;
	const [session, attempt, digest] = fields;
	if (typeof session !== "string" || !session || typeof attempt !== "string" || !attempt) return;
	if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) return;
	return release(session, attempt, digest);
}

type Handler = (
	bytes: Buffer,
	signal: AbortSignal,
) => string | undefined | Promise<string | undefined>;

function serveRequest(socket: Socket, limit: number, handle: Handler) {
	const chunks: Buffer[] = [];
	const request = new AbortController();
	const timer = setTimeout(() => socket.destroy(), 1000);
	socket.once("close", () => {
		clearTimeout(timer);
		request.abort();
	});
	socket.on("error", () => socket.destroy());
	socket.on("data", (chunk: Buffer) => {
		if (socket.bytesRead > limit) return socket.destroy();
		chunks.push(chunk);
	});
	socket.once("end", async () => {
		if (socket.destroyed) return;
		try {
			const text = await handle(Buffer.concat(chunks), request.signal);
			if (!socket.destroyed) socket.end(JSON.stringify(text ?? null));
		} catch {
			socket.destroy();
		}
	});
}

/** Only an explicitly authorized embedding host receives the address. */
export function socketRecallOwner(
	permission: AbortSignal,
	publish: (path: string) => void | Promise<void>,
) {
	const channel = privateViewerSocket(permission, publish, 2048);
	return {
		suppression: channel.suppression,
		ready: (release: Release, lifetime: AbortSignal) =>
			channel.ready((bytes) => answer(bytes, release), lifetime),
	};
}

export function privateViewerSocket(
	permission: AbortSignal,
	publish: (path: string) => void | Promise<void>,
	limit: number,
) {
	const failure = new AbortController();
	const suppression = AbortSignal.any([permission, failure.signal]);
	return {
		suppression,
		async ready(handle: Handler, lifetime: AbortSignal) {
			const signal = AbortSignal.any([suppression, lifetime]);
			if (signal.aborted || !process.geteuid) return;
			const directory = privateDirectory();
			const path = join(directory, "r.sock");
			const clients = new Set<Socket>();
			let enabled = false;
			const server = createServer({ allowHalfOpen: true }, (socket) => {
				if (!enabled || signal.aborted) return socket.destroy();
				clients.add(socket);
				socket.once("close", () => clients.delete(socket));
				serveRequest(socket, limit, (bytes, request) => {
					if (enabled && !signal.aborted && privatePath(directory, path))
						return handle(bytes, request);
				});
			});
			server.maxConnections = 8;
			const stop = () => {
				enabled = false;
				signal.removeEventListener("abort", stop);
				for (const client of clients) client.destroy();
				server.close();
			};
			server.once("close", () => {
				try {
					rmdirSync(directory);
				} catch {
					/* Never remove unexpected contents. */
				}
			});
			try {
				await new Promise<void>((resolve, reject) => {
					server.once("error", reject);
					server.listen(path, resolve);
				});
				server.on("error", () => failure.abort());
				if (signal.aborted) return stop();
				chmodSync(path, 0o600);
				if (!privatePath(directory, path)) return stop();
				signal.addEventListener("abort", stop, { once: true });
				enabled = true;
				await publish(path);
			} catch (error) {
				stop();
				throw error;
			}
		},
	};
}
