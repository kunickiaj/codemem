/**
 * Real devices for sync tests: each has its own process, store and keys, and reaches the others
 * through a built-in coordinator and the encrypted direct transport. Nothing in the product is
 * replaced. The harness adds a clock the test can move, and a way to cut a device's connections.
 *
 * It imports only Node built-ins and types from codemem, so a tear model can drive it from Bun,
 * which can't load better-sqlite3, and a vitest file can drive it from Node.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { ChannelReply } from "./process-channel.js";
import {
	COORDINATOR_WIRE,
	type CoordinatorCommand,
	type CoordinatorOpened,
	type CoordinatorSpec,
	type DeviceCommand,
	type DeviceOpened,
	type DeviceReport,
	type DeviceSpec,
	RESETS_SPACE,
	repositoryOf,
} from "./protocol.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CORE = join(HERE, "../../../core/src");
const GROUP = "team";
const ADMIN_SECRET = "synthetic-admin-secret";
/** Any fixed moment. Every run starts here, so stored times repeat. */
const START = Date.parse("2026-01-05T09:00:00Z");
const REPLY_TIMEOUT_MS = 60_000;
/**
 * Longer than any wait before something is tried again: failed passes (30 minutes), and a second
 * start over or a change that waits (up to a day).
 */
const PAST_ANY_BACKOFF_MS = 25 * 60 * 60_000;
/** The daemon's default interval. */
const PASS_INTERVAL_MS = 2 * 60_000;
const MAX_SETTLE_ROUNDS = 10;

interface HarnessProcess<Command extends { do: string }> {
	send(command: Command): Promise<unknown>;
	/** Ends the process at once, as a crash or a power loss would. */
	kill(): Promise<void>;
}

/** The end of what a process logged, for the error that reports its failure. */
function lastLines(child: ChildProcess): () => string {
	let text = "";
	child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
		text = (text + chunk).slice(-4000);
	});
	return () => text;
}

function startProcess<Command extends { do: string }>(
	file: string,
	spec: { at: number },
	clock: () => number,
	resetsSpace?: string,
): HarnessProcess<Command> {
	const { PATH = "", TMPDIR = "/tmp" } = process.env;
	const modules = [join(CORE, "test-process-isolation.ts"), "tsx"];
	if (resetsSpace) modules.push(join(HERE, "resetting-peer.ts"));
	const imports = modules.flatMap((module) => ["--import", module]);
	const args = ["--conditions", "source", ...imports, join(HERE, file), JSON.stringify(spec)];
	const misbehaves = resetsSpace ? { [RESETS_SPACE]: resetsSpace } : {};
	const child = spawn("node", args, {
		cwd: CORE,
		env: { PATH, TMPDIR, CODEMEM_EMBEDDING_DISABLED: "1", ...misbehaves },
		stdio: ["pipe", "pipe", "pipe"],
	});
	const logged = lastLines(child);
	const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	async function send(command: Command): Promise<unknown> {
		child.stdin.write(`${JSON.stringify({ at: clock(), command })}\n`);
		const timer = setTimeout(() => child.kill("SIGKILL"), REPLY_TIMEOUT_MS);
		const { value: line, done } = await replies.next();
		clearTimeout(timer);
		if (done) throw new Error(`${file} stopped during ${command.do}: ${logged()}`);
		const reply = JSON.parse(line) as ChannelReply;
		if (!reply.ok) throw new Error(`${command.do}: ${reply.error}`);
		return reply.value;
	}
	return {
		send,
		async kill() {
			child.kill("SIGKILL");
			await exited;
		},
	};
}

export interface Observation {
	/** The running devices. */
	devices: Record<string, DeviceReport>;
	/** The coordinator's current members, by Space. */
	members: Record<string, string[]>;
}

export interface HarnessOptions {
	/** An empty directory for every store, key and config file. The caller removes it. */
	dir: string;
	devices: readonly string[];
	/** The devices that start as members of each Space. */
	spaces: Record<string, readonly string[]>;
	/** The Space each Project's record names at the start. */
	projects: Record<string, string>;
}

/** A closed harness's files and what the next one needs to continue from them. */
export interface HarnessCopy {
	dir: string;
	network: CoordinatorOpened;
	now: number;
	effects: number;
}

export class DeviceHarness {
	private now = START;
	private effects = 0;
	private readonly devices = new Map<string, HarnessProcess<DeviceCommand>>();
	private coordinator!: HarnessProcess<CoordinatorCommand>;
	private network!: CoordinatorOpened;
	/** Whether devices reach each other only over the coordinator's relay. */
	private relayOnly = false;

	private constructor(private readonly options: HarnessOptions) {}

	/**
	 * Starts everything, pairs every device with every other, and lets each run a pass. With a
	 * `copy`, it starts from another harness's files instead, which is faster.
	 */
	static async open(options: HarnessOptions, copy?: HarnessCopy): Promise<DeviceHarness> {
		const harness = new DeviceHarness(options);
		try {
			if (copy) harness.restore(copy);
			await harness.startCoordinator(copy?.network ?? null);
			const opened = await Promise.all(options.devices.map((id) => harness.startDevice(id)));
			if (!copy) await harness.setUpTeam(opened);
			return harness;
		} catch (error) {
			await harness.close();
			throw error;
		}
	}

	private restore(copy: HarnessCopy): void {
		cpSync(copy.dir, this.options.dir, { recursive: true });
		this.now = copy.now;
		this.effects = copy.effects;
	}

	/**
	 * Stops everything and keeps the files, for `open` to start from. Stores hold the coordinator's
	 * address, so a copy listens on the same ports, and only one can be open at a time.
	 */
	async keep(): Promise<HarnessCopy> {
		await this.close();
		return {
			dir: this.options.dir,
			network: this.network,
			now: this.now,
			effects: this.effects,
		};
	}

	private async startCoordinator(ports: CoordinatorOpened | null): Promise<void> {
		const { dir, devices } = this.options;
		const spec: CoordinatorSpec = {
			dbPath: join(dir, "coordinator.sqlite"),
			group: GROUP,
			adminSecret: ADMIN_SECRET,
			devices,
			ports,
			at: this.now,
		};
		this.coordinator = startProcess("coordinator-process.ts", spec, () => this.now);
		this.network = (await this.coordinator.send({ do: "open" })) as CoordinatorOpened;
	}

	/**
	 * Starts a device on its directory. After a stop, that is a restart. With `resetsSpace`, the
	 * device misbehaves: it answers pulls of the default stream with a reset that names that Space.
	 */
	async startDevice(id: string, resetsSpace?: string): Promise<DeviceOpened> {
		const dir = join(this.options.dir, id);
		const advertise = `127.0.0.1:${this.network.wirePorts[id]}`;
		mkdirSync(join(dir, "keys"), { recursive: true });
		const config = {
			sync_enabled: true,
			sync_host: "127.0.0.1",
			sync_advertise: advertise,
			sync_coordinator_url: this.coordinatorUrl,
			sync_coordinator_group: GROUP,
			// Longer than the time `settle` skips, so a device that just ran a pass isn't taken for offline.
			sync_coordinator_presence_ttl_s: 48 * 60 * 60,
		};
		writeFileSync(join(dir, "config.json"), JSON.stringify(config));
		const seed = this.options.devices.indexOf(id) + 1;
		const spec: DeviceSpec = { id, group: GROUP, dir, advertise, at: this.now, seed };
		const clock = () => this.now;
		const device = startProcess<DeviceCommand>("device-process.ts", spec, clock, resetsSpace);
		this.devices.set(id, device);
		const opened = (await device.send({ do: "open" })) as DeviceOpened;
		await this.coordinator.send({ do: "route", device: id, port: opened.port });
		return opened;
	}

	async stopDevice(id: string): Promise<void> {
		await this.device(id).kill();
		this.devices.delete(id);
		await this.coordinator.send({ do: "route", device: id, port: null });
	}

	private async setUpTeam(opened: readonly DeviceOpened[]): Promise<void> {
		await this.admin("groups", { group_id: GROUP });
		for (const { payload } of opened) {
			const { device_id, fingerprint, public_key } = payload;
			await this.admin("devices", { group_id: GROUP, device_id, fingerprint, public_key });
		}
		for (const [space, members] of Object.entries(this.options.spaces))
			await this.createSpace(space, members);
		for (const [id, device] of this.devices)
			for (const { payload } of opened)
				if (payload.device_id !== id) await device.send({ do: "pair", payload });
		// Records need members whose presence says they read records, so every device reports first.
		for (const id of this.options.devices) await this.pass(id);
		for (const [project, space] of Object.entries(this.options.projects))
			await this.recordProject(project, space);
		for (const id of this.options.devices) await this.pass(id);
	}

	private async createSpace(space: string, members: readonly string[]): Promise<void> {
		await this.admin(`groups/${GROUP}/scopes`, {
			scope_id: space,
			label: space,
			kind: "team",
			authority_type: "coordinator",
			coordinator_id: this.coordinatorUrl,
		});
		for (const device of members) await this.grant(space, device);
	}

	private get coordinatorUrl(): string {
		return `http://127.0.0.1:${this.network.wirePorts[COORDINATOR_WIRE]}`;
	}

	private device(id: string): HarnessProcess<DeviceCommand> {
		const device = this.devices.get(id);
		if (!device) throw new Error(`${id} is stopped`);
		return device;
	}

	/** Calls one of the coordinator's admin routes. */
	private async admin(path: string, body?: object): Promise<Record<string, unknown>> {
		const response = await fetch(`http://127.0.0.1:${this.network.port}/v1/admin/${path}`, {
			method: body ? "POST" : "GET",
			headers: {
				"content-type": "application/json",
				"X-Codemem-Coordinator-Admin": ADMIN_SECRET,
			},
			body: body && JSON.stringify(body),
		});
		const answer = (await response.json()) as Record<string, unknown>;
		if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(answer)}`);
		return answer;
	}

	/** Each coordinator write needs an id of its own. */
	private effect(): string {
		this.effects += 1;
		return `effect-${this.effects}`;
	}

	grant(space: string, device: string): Promise<unknown> {
		const body = { effect_id: this.effect(), device_id: device, role: "member" };
		return this.admin(`groups/${GROUP}/scopes/${space}/members`, body);
	}

	revoke(space: string, device: string): Promise<unknown> {
		const path = `groups/${GROUP}/scopes/${space}/members/${device}/revoke`;
		return this.admin(path, { effect_id: this.effect() });
	}

	removeDevice(device: string): Promise<unknown> {
		return this.admin("devices/remove", { group_id: GROUP, device_id: device });
	}

	/** Points a Project's record at a Space. Each author then refiles its own memories. */
	recordProject(project: string, space: string): Promise<unknown> {
		return this.admin(`groups/${GROUP}/project-spaces`, {
			project_name: project,
			scope_id: space,
			approved_remotes: [repositoryOf(project)],
			effect_id: this.effect(),
		});
	}

	/** The Spaces' current members as the coordinator lists them. */
	async members(): Promise<Record<string, string[]>> {
		const lists = Object.keys(this.options.spaces).map(async (space) => {
			const { items } = await this.admin(`groups/${GROUP}/scopes/${space}/members`);
			const rows = items as Array<{ device_id: string; status: string }>;
			const active = rows.filter(({ status }) => status === "active");
			return [space, active.map(({ device_id }) => device_id).sort()] as const;
		});
		return Object.fromEntries(await Promise.all(lists));
	}

	/** Moves every process's clock forward. */
	async advance(ms: number): Promise<void> {
		this.now += ms;
		const processes = [this.coordinator, ...this.devices.values()];
		await Promise.all(processes.map((each) => each.send({ do: "clock" })));
	}

	/**
	 * One pass of a device's sync daemon. With `cut`, connections to that peer end once this many
	 * bytes have crossed, and stay unavailable for the rest of the pass.
	 */
	async pass(id: string, cut?: { peer: string; bytes: number }): Promise<void> {
		// Relay admission lets a device open only so many connections a minute, by this clock.
		await this.advance(this.relayOnly ? 30_000 : 5_000);
		if (this.relayOnly) await this.sendRelay(this.network.relay);
		if (cut) await this.allow(cut.peer, cut.bytes);
		await this.device(id).send({ do: "pass" });
		if (cut) await this.allow(cut.peer, this.relayOnly ? 0 : null);
	}

	private allow(device: string, bytes: number | null): Promise<unknown> {
		return this.coordinator.send({ do: "allow", device, bytes });
	}

	private async sendRelay(config: CoordinatorOpened["relay"] | null): Promise<void> {
		// One at a time: the relay accepts two pending connections from an address.
		for (const device of this.devices.values()) await device.send({ do: "relay", config });
	}

	/**
	 * How devices reach each other from now on. With "relay", every direct connection fails and all
	 * devices use the coordinator's relay. With "direct", no device uses the relay.
	 */
	async connect(by: "direct" | "relay"): Promise<void> {
		this.relayOnly = by === "relay";
		for (const id of this.options.devices) await this.reachable(id, !this.relayOnly);
		if (!this.relayOnly) await this.sendRelay(null);
	}

	/** Lets others connect directly to a device, or not. It can still connect to them. */
	reachable(id: string, reachable: boolean): Promise<unknown> {
		return this.allow(id, reachable ? null : 0);
	}

	/** Lets devices reach the coordinator and its relay, or not. Its admin routes always answer. */
	coordinatorReachable(reachable: boolean): Promise<unknown> {
		return this.reachable(COORDINATOR_WIRE, reachable);
	}

	/** Deletes the device's whole sync log. What it stores stays. */
	prune(id: string): Promise<unknown> {
		return this.device(id).send({ do: "prune" });
	}

	write(id: string, memory: { title: string; project: string; text: string }): Promise<unknown> {
		return this.device(id).send({ do: "write", ...memory });
	}

	edit(id: string, title: string, text: string): Promise<unknown> {
		return this.device(id).send({ do: "edit", title, text });
	}

	forget(id: string, title: string): Promise<unknown> {
		return this.device(id).send({ do: "forget", title });
	}

	/** Stops sending the Project to the peer. What the peer holds already stays there. */
	filter(id: string, peer: string, project: string): Promise<unknown> {
		return this.device(id).send({ do: "filter", peer, project });
	}

	/**
	 * Gives the device a second copy of a memory, in another Space. Works only for a memory that the
	 * device received.
	 */
	duplicate(id: string, title: string, space: string): Promise<unknown> {
		return this.device(id).send({ do: "duplicate", title, space });
	}

	/** Deletes the device's copy in this Space, while it holds another. */
	removeDuplicate(id: string, title: string, space: string): Promise<unknown> {
		return this.device(id).send({ do: "removeDuplicate", title, space });
	}

	async report(id: string): Promise<DeviceReport> {
		return (await this.device(id).send({ do: "report" })) as DeviceReport;
	}

	/** What every running device holds, and the coordinator's current members. */
	async observe(): Promise<Observation> {
		const ids = this.options.devices.filter((id) => this.devices.has(id));
		const reports = await Promise.all(ids.map(async (id) => [id, await this.report(id)] as const));
		return { devices: Object.fromEntries(reports), members: await this.members() };
	}

	/**
	 * Starts stopped devices, skips past any backoff, then runs every device's pass at the daemon's
	 * interval until two rounds in a row change nothing. The skip happens once: after it, a device's
	 * peers have confirmed the memberships they check it against, as running daemons keep them.
	 * Returns false when the devices are still changing after `MAX_SETTLE_ROUNDS`.
	 */
	async settle(): Promise<boolean> {
		for (const id of this.options.devices) if (!this.devices.has(id)) await this.startDevice(id);
		await this.advance(PAST_ANY_BACKOFF_MS);
		let before = "";
		let unchanged = 0;
		for (let round = 0; round < MAX_SETTLE_ROUNDS; round += 1) {
			for (const id of this.options.devices) await this.pass(id);
			const { devices } = await this.observe();
			const after = JSON.stringify(
				Object.values(devices).map(({ memories, extraCopies }) => [memories, extraCopies]),
			);
			unchanged = after === before ? unchanged + 1 : 0;
			if (unchanged === 2) return true;
			before = after;
			await this.advance(PASS_INTERVAL_MS);
		}
		return false;
	}

	async close(): Promise<void> {
		await Promise.all([...this.devices.values()].map((device) => device.kill()));
		await this.coordinator?.kill();
	}
}
