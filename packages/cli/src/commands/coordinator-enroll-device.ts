import { readFileSync } from "node:fs";
import * as p from "@clack/prompts";
import {
	coordinatorRemoteTarget,
	fingerprintPublicKey,
	RemoteCoordinatorRequestError,
	RestoredAccessRefusedError,
	readCodememConfigFile,
	readCodememConfigFileAtPath,
} from "@codemem/core";
import { Command } from "commander";
import { keepSecretChecked } from "../admin-secret-options.js";
import { helpStyle } from "../help-style.js";
import {
	addConfigOption,
	addDbOption,
	addJsonOption,
	emitJsonError,
	resolveDbOpt,
} from "../shared-options.js";
import { enrollDeviceHere, enrollHostedDeviceHere } from "./this-device-db.js";

interface Options {
	fingerprint?: string;
	publicKey?: string;
	publicKeyFile?: string;
	name?: string;
	remoteUrl?: string;
	config?: string;
	db?: string;
	dbPath?: string;
	json?: boolean;
}

interface Device {
	groupId: string;
	deviceId: string;
	fingerprint: string;
	publicKey: string;
	displayName: string | null;
}

const SHARES_NOTHING =
	"Enrolling alone shares nothing. What the device gets depends on the Teams and Projects of the person it belongs to.";

const OFF_HERE =
	"This device, or another device with the same key, is turned off in this group. Find it with codemem coordinator device list <group> --include-disabled, then turn it on with codemem coordinator device enable <group> <device-id>.";

const OFF_HOSTED =
	"This device, or another device with the same key, is turned off in this group. Enrolling doesn't turn it on. Turn it on in the Viewer under Advanced → Coordinator Administration, then try again.";

const NO_ADMIN_SECRET =
	"No coordinator admin secret. Set CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET, or sync_coordinator_admin_secret in the codemem config.";

const ANOTHER_KEY =
	"This group already has the device ID with a different key. Nothing was changed. Check whose device it is before you remove the old enrollment.";

function fail(options: Options, code: string, message: string, exitCode = 1) {
	if (options.json) return emitJsonError(code, message, exitCode);
	p.log.error(message);
	process.exitCode = exitCode;
}

function readPublicKey(options: Options): string {
	const inline = String(options.publicKey ?? "").trim();
	const filePath = String(options.publicKeyFile ?? "").trim();
	if (inline && filePath) throw new Error("Use only one of --public-key or --public-key-file");
	if (!filePath) {
		if (!inline) throw new Error("Public key required via --public-key or --public-key-file");
		return inline;
	}
	const text = readFileSync(filePath, "utf8").trim();
	if (!text) throw new Error(`Public key file is empty: ${filePath}`);
	return text;
}

function reportRefusal(options: Options, error: unknown) {
	const message = error instanceof Error ? error.message : String(error);
	const code = error instanceof RemoteCoordinatorRequestError ? error.code : message;
	if (code === "device_disabled")
		return fail(
			options,
			options.remoteUrl ? code : "enroll_failed",
			options.remoteUrl ? OFF_HOSTED : OFF_HERE,
		);
	if (code === "device_enrolled_with_another_key") return fail(options, code, ANOTHER_KEY);
	const ruled = error instanceof RestoredAccessRefusedError ? error.code : "enroll_failed";
	return fail(options, ruled, message);
}

function report(options: Options, device: Device, row: object, alreadyEnrolled?: boolean) {
	if (options.json) {
		const answer =
			alreadyEnrolled === undefined ? row : { ...row, already_enrolled: alreadyEnrolled };
		console.log(JSON.stringify(answer, null, 2));
		return;
	}
	const { display_name: name } = row as { display_name?: string | null };
	p.intro("codemem coordinator device enroll");
	p.log.success(
		alreadyEnrolled
			? `${device.deviceId} is already enrolled in ${device.groupId}. Nothing was changed.`
			: `Enrolled ${device.deviceId} in ${device.groupId}`,
	);
	p.log.info(SHARES_NOTHING);
	p.outro(name ?? device.deviceId);
}

async function enrollHosted(options: Options, device: Device, remoteUrl: string) {
	if (resolveDbOpt(options))
		return fail(
			options,
			"usage_error",
			"--db-path names a local coordinator database. Leave it out with --remote-url.",
			2,
		);
	// One read of the config, so the secret is checked against the settings it came from.
	const config = keepSecretChecked(
		options.config ? readCodememConfigFileAtPath(options.config) : readCodememConfigFile(),
	);
	const { adminSecret } = coordinatorRemoteTarget(config);
	if (!adminSecret) return fail(options, "admin_secret_missing", NO_ADMIN_SECRET);
	const answer = await enrollHostedDeviceHere({ ...device, remoteUrl, adminSecret });
	report(options, device, answer.enrollment, answer.alreadyEnrolled);
}

async function enrollDevice(group: string, id: string, options: Options) {
	try {
		const publicKey = readPublicKey(options);
		const fingerprint = String(options.fingerprint ?? "").trim();
		// The local command has always exited 2 here with --json only.
		if (!fingerprint)
			return fail(
				options,
				"usage_error",
				"Fingerprint required via --fingerprint",
				options.json ? 2 : 1,
			);
		if (fingerprintPublicKey(publicKey) !== fingerprint)
			return fail(
				options,
				"fingerprint_mismatch",
				"Fingerprint does not match the provided public key",
			);
		const device: Device = {
			groupId: group.trim(),
			deviceId: id.trim(),
			fingerprint,
			publicKey,
			displayName: options.name?.trim() || null,
		};
		const remoteUrl = options.remoteUrl?.trim();
		// An empty value, as from an unset variable, must not fall through to a local write.
		if (remoteUrl === "")
			return fail(options, "usage_error", "--remote-url needs a coordinator address.", 2);
		if (remoteUrl) return await enrollHosted(options, device, remoteUrl);
		const row = await enrollDeviceHere({ ...device, dbPath: resolveDbOpt(options) ?? null });
		report(options, device, row);
	} catch (error) {
		reportRefusal(options, error);
	}
}

export function buildCoordinatorEnrollDeviceCommand() {
	const command = new Command("enroll")
		.configureHelp(helpStyle)
		.description("Enroll a device in a coordinator group")
		.argument("<group>", "group id")
		.argument("<device-id>", "device id")
		.option("--fingerprint <fingerprint>", "device fingerprint")
		.option("--public-key <key>", "device public key")
		.option("--public-key-file <path>", "path to device public key")
		.option("--name <name>", "display name")
		.option("--remote-url <url>", "enroll on a hosted coordinator");
	addConfigOption(command);
	addDbOption(command);
	addJsonOption(command);
	return command.action(enrollDevice);
}
