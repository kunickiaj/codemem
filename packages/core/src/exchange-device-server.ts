import type { Database } from "./db.js";
import { exchangeClosedTo } from "./exchange-peer-kind.js";
import { withExchangeRecordRereads } from "./exchange-peer-sync.js";
import { createExchangeServer, type ExchangeServer } from "./exchange-serve.js";
import { SYNC_EXCHANGE_AVAILABLE } from "./exchange-switch.js";
import type { SecretScanner } from "./secret-scanner.js";
import { ensureDeviceIdentity, loadPublicKey } from "./sync-identity.js";

/**
 * This device's answering side of the exchange. Make one per process and give it to the direct and
 * the relay listener, so that they share what one peer may ask. Undefined while the build doesn't
 * offer the exchange.
 */
export function createDeviceExchangeServer(
	{ db, dbPath, scanner }: { db: Database; dbPath?: string; scanner?: SecretScanner },
	{ keysDir }: { keysDir?: string } = {},
): ExchangeServer | undefined {
	if (!SYNC_EXCHANGE_AVAILABLE) return undefined;
	const [localDeviceId] = ensureDeviceIdentity(db, { keysDir });
	const localPublicKey = loadPublicKey(keysDir);
	if (!localPublicKey) throw new Error("public key missing");
	const server = createExchangeServer({
		db,
		localDeviceId,
		localPublicKey,
		keysDir,
		scanner,
		closedTo: (peerDeviceId) => exchangeClosedTo(db, peerDeviceId),
	});
	return withExchangeRecordRereads(server, { db, keysDir, dbPath });
}
