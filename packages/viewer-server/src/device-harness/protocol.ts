/** What the harness driver and its processes say to each other. */
import type { RelayGroupClientConfig } from "../../../core/src/relay-client-config.js";
import type { PairingPayload } from "../../../core/src/sync-transport-evidence.js";

/** The wire in front of the coordinator, which carries what devices ask it and its relay. */
export const COORDINATOR_WIRE = "coordinator";

export interface CoordinatorSpec {
	dbPath: string;
	group: string;
	adminSecret: string;
	devices: readonly string[];
	/** The ports to use again, or null to take free ones. */
	ports: CoordinatorOpened | null;
	at: number;
}
export type CoordinatorCommand =
	| { do: "open" }
	| { do: "clock" }
	/** Where the wire sends connections for a device, or null while the device is stopped. */
	| { do: "route"; device: string; port: number | null }
	/** Cuts a wire's connections after this many bytes, counted in both directions. */
	| { do: "allow"; device: string; bytes: number | null };
export interface CoordinatorOpened {
	/** Where the driver reaches the coordinator. No wire is in front of it, so it always answers. */
	port: number;
	wirePorts: Record<string, number>;
	relay: RelayGroupClientConfig;
}

export interface DeviceSpec {
	id: string;
	group: string;
	/** Holds the device's store, keys and config file. */
	dir: string;
	/** The address other devices are told, which is the device's wire. */
	advertise: string;
	at: number;
	seed: number;
}
export type DeviceCommand =
	| { do: "open" }
	| { do: "clock" }
	/** Accepts another device's pairing payload, as `codemem sync pair --accept` does. */
	| { do: "pair"; payload: PairingPayload }
	| { do: "write"; title: string; project: string; text: string }
	| { do: "edit"; title: string; text: string }
	| { do: "forget"; title: string }
	/** Stops sending a Project to a peer, as the Project filter of a pairing does. */
	| { do: "filter"; peer: string; project: string }
	/**
	 * Stores a second copy of a memory in another Space. Sync no longer makes one on purpose, but
	 * stores from earlier releases can hold them. Works only for a memory that the device received.
	 */
	| { do: "duplicate"; title: string; space: string }
	/** Deletes the copy in this Space, so the other one is left as if it had been the only one. */
	| { do: "removeDuplicate"; title: string; space: string }
	/** Deletes the device's whole sync log, as retention does with entries that are old enough. */
	| { do: "prune" }
	/** Registers with the relay, or renews that as `serve` does each minute. Null leaves the relay. */
	| { do: "relay"; config: RelayGroupClientConfig | null }
	/** One pass of the sync daemon. */
	| { do: "pass" }
	| { do: "report" };
export interface DeviceOpened {
	port: number;
	payload: PairingPayload;
}

/** A stored memory. `live` is false for a forgotten one whose row is still there. */
export interface StoredCopy {
	/** The same on every device that holds the memory. */
	key: string;
	live: boolean;
	/** Whether someone using this device may read it. */
	readable: boolean;
	text: string;
	revision: number;
	space: string;
	/** Another device wrote it. */
	received: boolean;
	/** The device lists this very version, or its deletion, as a change it did not apply. */
	listed: boolean;
}
export interface SyncAttempt {
	/** Null when it worked. */
	error: string | null;
	transport: string | null;
}
export interface DeviceReport {
	/** One copy by title: the live one stored first, or the one stored first if none is live. */
	memories: Record<string, StoredCopy>;
	/** Every other stored copy, for the titles that have more than one. */
	extraCopies: Record<string, StoredCopy[]>;
	/** The keys of memories this device holds a deletion record for. */
	deletions: string[];
	/** The devices this one holds as current members, by Space. */
	members: Record<string, string[]>;
	/** This device's last attempt to sync with each peer. */
	attempts: Record<string, SyncAttempt>;
}

/** The repository a synthetic Project is checked out from, which its record approves. */
export const repositoryOf = (project: string): string => `example.test/site/${project}`;

/** The variable that tells a misbehaving device which Space its resets name. */
export const RESETS_SPACE = "HARNESS_RESETS_SPACE";
