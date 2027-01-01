/** Requests to a checked address, over real TLS. The server listens only on 127.0.0.1. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { fetchFrom } from "./person-invitation-transport.js";

const NAME = "localhost";
const CERTIFICATE = `req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=${NAME} -addext subjectAltName=DNS:${NAME}`;
const trusted = getCACertificates("default");
const answer = vi.fn<(request: IncomingMessage, response: ServerResponse) => void>();
let dir: string;
let server: Server;
const at = (name: string) => `https://${name}:${(server.address() as AddressInfo).port}/path`;

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-invitation-transport-"));
	const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
	const files = ["-keyout", key, "-out", cert];
	execFileSync("openssl", [...CERTIFICATE.split(" "), ...files], { stdio: "ignore" });
	setDefaultCACertificates([...trusted, readFileSync(cert, "utf8")]);
	server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, answer);
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
});
beforeEach(() => void answer.mockReset());
afterAll(async () => {
	setDefaultCACertificates(trusted);
	await new Promise((resolve) => {
		server.close(resolve);
	});
	rmSync(dir, { recursive: true, force: true });
});

it("connects to the checked address and checks the certificate for the name", async () => {
	const received: unknown[] = [];
	answer.mockImplementation(async (request, response) => {
		const chunks = await request.toArray();
		const { host, "content-type": type, cookie } = request.headers;
		received.push([request.method, request.url, host, type, cookie, String(Buffer.concat(chunks))]);
		response.writeHead(409, { "Content-Type": "application/json" }).end('{"error":"x"}');
	});
	const headers = { "Content-Type": "application/json" };
	const sent = { method: "POST", body: '{"a":1}', headers };
	const response = await fetchFrom(["127.0.0.1"])(at(NAME), sent);
	expect([response.status, await response.json()]).toEqual([409, { error: "x" }]);
	const host = new URL(at(NAME)).host;
	expect(received).toEqual([["POST", "/path", host, "application/json", undefined, '{"a":1}']]);
});

it("connects to no other address that the name stands for", async () => {
	await expect(fetchFrom(["::1"])(at(NAME), {})).rejects.toThrow();
	expect(answer).not.toHaveBeenCalled();
});

it("sends nothing when the certificate belongs to another name", async () => {
	await expect(fetchFrom(["127.0.0.1"])(at("127.0.0.1"), {})).rejects.toMatchObject({
		code: "ERR_TLS_CERT_ALTNAME_INVALID",
	});
	expect(answer).not.toHaveBeenCalled();
});

it("follows no redirect", async () => {
	answer.mockImplementation((_request, response) => {
		response.writeHead(307, { Location: at(NAME) }).end();
	});
	expect((await fetchFrom(["127.0.0.1"])(at(NAME), {})).status).toBe(307);
	expect(answer).toHaveBeenCalledOnce();
});

it("stops with its signal, also while the answer arrives", async () => {
	answer.mockImplementation((_request, response) => {
		response.writeHead(200).write("{");
	});
	const controller = new AbortController();
	const response = await fetchFrom(["127.0.0.1"])(at(NAME), { signal: controller.signal });
	const body = response.text();
	controller.abort();
	await expect(body).rejects.toThrow();
	await expect(fetchFrom(["127.0.0.1"])(at(NAME), { signal: controller.signal })).rejects.toThrow();
});
