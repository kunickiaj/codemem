/** Sends requests only to addresses that were checked before. */
import { request } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";

const resolveTo = (addresses: readonly string[]): LookupFunction => {
	const known = addresses.map((address) => ({ address, family: isIP(address) }));
	return (_hostname, { all }, callback) => {
		if (all) callback(null, known);
		else callback(null, known[0]?.address ?? "", known[0]?.family);
	};
};

/**
 * A `fetch` for https that never looks the host name up itself. Whoever runs the name's DNS could
 * otherwise give the check a public address, and the connection a private one. The certificate still
 * has to be valid for the name. It follows no redirect.
 */
export function fetchFrom(addresses: readonly string[]): typeof globalThis.fetch {
	return (url, init) =>
		new Promise((resolve, reject) => {
			const sent = request(
				String(url),
				{
					agent: false,
					method: init?.method,
					headers: init?.headers as Record<string, string>,
					signal: init?.signal ?? undefined,
					lookup: resolveTo(addresses),
				},
				(answer) => {
					try {
						const body = Readable.toWeb(answer) as ReadableStream<Uint8Array>;
						resolve(new Response(body, { status: answer.statusCode }));
					} catch (error) {
						answer.destroy();
						reject(error);
					}
				},
			);
			sent.on("error", reject);
			sent.end(init?.body);
		});
}
