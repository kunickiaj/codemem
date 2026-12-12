import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertStatus } from "./assert.js";
import { ADMIN_SECRET } from "./coordinator.js";
import type { ScenarioContext } from "./scenario-context.js";
import { waitFor } from "./wait.js";

/** The coordinator's HTTPS address inside the fleet, as devices reach it in production. */
export const COORDINATOR_HTTPS_URL = "https://coordinator:7443";
const CA_PATH = "/config/coordinator-ca.pem";
/** Each device process trusts the coordinator's self-signed certificate. */
export const TLS_ENV = [`NODE_EXTRA_CA_CERTS=${CA_PATH}`];

function makeCertificate(ctx: ScenarioContext, peers: readonly string[], prefix: string) {
	const directory = mkdtempSync(join(tmpdir(), "codemem-e2e-tls-"));
	try {
		const key = join(directory, "key.pem");
		const cert = join(directory, "cert.pem");
		const made = spawnSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-nodes",
				"-days",
				"1",
				"-subj",
				"/CN=coordinator",
				"-addext",
				"subjectAltName=DNS:coordinator",
				"-keyout",
				key,
				"-out",
				cert,
			],
			{ encoding: "utf8" },
		);
		assertStatus(made.status, 0, `openssl couldn't make the coordinator certificate: ${made.stderr}`);
		ctx.compose.copyToContainer(key, "coordinator:/data/tls-key.pem", `${prefix}-tls-key`);
		ctx.compose.copyToContainer(cert, "coordinator:/data/tls-cert.pem", `${prefix}-tls-cert`);
		for (const peer of peers)
			ctx.compose.copyToContainer(cert, `${peer}:${CA_PATH}`, `${prefix}-tls-ca-${peer}`);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

/**
 * Puts TLS in front of the coordinator with a certificate for `coordinator`
 * made for this run, and gives each device the certificate to trust.
 */
export async function serveCoordinatorOverHttps(
	ctx: ScenarioContext,
	peers: readonly string[],
	prefix: string,
): Promise<void> {
	makeCertificate(ctx, peers, prefix);
	// Passes each TLS connection through to the coordinator's plain listener.
	const proxy = [
		"import { readFileSync } from 'node:fs';",
		"import { connect } from 'node:net';",
		"import { createServer } from 'node:tls';",
		"const options = { key: readFileSync('/data/tls-key.pem'), cert: readFileSync('/data/tls-cert.pem') };",
		"createServer(options, (client) => {",
		"  const upstream = connect(7347, '127.0.0.1');",
		"  client.pipe(upstream).pipe(client);",
		"  client.on('error', () => upstream.destroy());",
		"  upstream.on('error', () => client.destroy());",
		"}).listen(7443, '0.0.0.0');",
	].join("\n");
	assertStatus(
		ctx.compose.execDetached(
			"coordinator",
			["node", "--input-type=module", "-e", proxy],
			`${prefix}-tls-proxy`,
		).status,
		0,
		"the coordinator's TLS proxy didn't start",
	);
	const [probePeer] = peers;
	if (!probePeer) return;
	await waitFor(
		async () => {
			const probe = ctx.compose.exec(
				probePeer,
				[
					"env",
					...TLS_ENV,
					"node",
					"--input-type=module",
					"-e",
					`const res = await fetch('${COORDINATOR_HTTPS_URL}/v1/admin/devices?group_id=healthcheck', { headers: { 'X-Codemem-Coordinator-Admin': '${ADMIN_SECRET}' } }); process.exit(res.status === 200 || res.status === 400 ? 0 : 1);`,
				],
				`${prefix}-tls-probe`,
				30_000,
				true,
			);
			assertStatus(probe.status, 0, `${probePeer} can't reach ${COORDINATOR_HTTPS_URL}: ${probe.stderr}`);
		},
		{ description: "the coordinator answers over HTTPS", timeoutMs: 60_000, intervalMs: 2_000 },
	);
}
