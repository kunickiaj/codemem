import type { Database } from "./db.js";
import type { ApplyPace } from "./exchange-apply.js";
import type { PassLink } from "./exchange-pass-link.js";
import type { SpaceAccess } from "./exchange-serve.js";
import type { PlaceForWriter } from "./exchange-serve-write.js";
import type { SecretScanner } from "./secret-scanner.js";
import type { ApplyReplicationOpsOptions } from "./sync-replication.js";

/* What the steps of one pass share. */

/** How one stream of a pass ended. */
export type StreamOutcome =
	/** Everything that the writer has now was taken. */
	| "done"
	/** The pass goes on here next time. */
	| "more"
	/** A change waits on the side that receives, or its content does. */
	| "waiting"
	| "refused"
	/** The stream has to be read again from the start. */
	| "start_over"
	| "bad_position"
	/** A change is larger than a request may be. It goes when the peer reads it. */
	| "too_large"
	| "failed";

export interface PassRun {
	link: PassLink;
	db: Database;
	localDeviceId: string;
	keysDir?: string;
	scanner?: SecretScanner;
	/** The ID of this device's log. */
	logId: string;
	/** The ID of the peer's log, and its pairing with this device. */
	peerLogId: string;
	peerPairingInstanceId: string;
	/** By this device's own records, as they are now. */
	access: (space: string) => SpaceAccess;
	/** For changes and notices received from this peer. */
	inbound: ApplyReplicationOpsOptions;
	pace: ApplyPace;
	upsertMemoryIds: number[];
	deletedMemoryIds: number[];
}

/** A Space that the peer takes part in, and where it is in this device's log. */
export interface AuthorizedSpace {
	space: string;
	answer: Exclude<SpaceAccess, "no">;
	place: PlaceForWriter;
}
