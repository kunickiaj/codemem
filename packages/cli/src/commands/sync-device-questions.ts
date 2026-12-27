/**
 * `codemem sync peers confirm` and `codemem sync peers approve-key`: what only a person can answer
 * about a paired device. Without a device, each lists what is open.
 */

import * as p from "@clack/prompts";
import {
	answerDeviceQuestion,
	type DeviceQuestion,
	type DeviceQuestionKind,
	listDeviceQuestions,
	MemoryStore,
	resolveDbPath,
} from "@codemem/core";
import { Command } from "commander";
import { helpStyle } from "../help-style.js";
import { addDbOption, addJsonOption, emitJsonError, resolveDbOpt } from "../shared-options.js";
import { printable } from "./sync-duplicates.js";

interface DeviceQuestionOptions {
	db?: string;
	dbPath?: string;
	json?: boolean;
	key?: string;
	revision?: string;
}

class DeviceQuestionRefusal extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly exitCode = 1,
	) {
		super(message);
	}
}

interface QuestionText {
	command: string;
	description: string;
	none: string;
	heading: string;
	/** Heads the devices that nothing here assigns. */
	otherHeading?: string;
	prompt: (label: string) => string;
	done: (label: string) => string;
}

/** A paired device that nothing here assigns. Only the person knows whether it is theirs. */
const listedApart = ({ kind, assigned }: DeviceQuestion) =>
	kind === "confirm_own_device" && !assigned;

const COMPARE =
	"On that device, `codemem sync pair --payload-only` prints its fingerprint, so you can compare.";

const TEXT: Record<DeviceQuestionKind, QuestionText> = {
	confirm_own_device: {
		command: "confirm",
		description: "Confirm that a paired device is yours",
		none: "No paired device waits for a confirmation.",
		heading: "These devices are assigned to you and not confirmed on this device:",
		otherHeading: "Other paired devices. Confirm one only if you use it yourself:",
		prompt: (label) => `Is ${label} your own device?`,
		done: (label) => `Confirmed ${label} as your device.`,
	},
	approve_key: {
		command: "approve-key",
		description: "Approve the new key of a device that had another one before",
		none: "No paired device has another key than before.",
		heading:
			"These devices have another key than before. That happens when codemem was set up again on a device, or when another device took its place:",
		prompt: (label) => `Does the new key belong to ${label}? Ask the person who uses it first.`,
		done: (label) => `Approved the new key of ${label}.`,
	},
};

const labelOf = ({ name, deviceId }: DeviceQuestion) => printable(name ?? deviceId);

function questionText(question: DeviceQuestion): string {
	const lines = [labelOf(question), `  device ID:   ${printable(question.deviceId)}`];
	for (const earlier of question.earlierFingerprints) lines.push(`  earlier key: ${earlier}`);
	const label = question.kind === "approve_key" ? "new key:     " : "key:         ";
	return [...lines, `  ${label}${question.fingerprint}`].join("\n");
}

function questionJson(question: DeviceQuestion) {
	const { deviceId, name, fingerprint, earlierFingerprints, assigned, revision } = question;
	return {
		peer_device_id: deviceId,
		name,
		fingerprint,
		earlier_fingerprints: earlierFingerprints,
		assigned,
		revision,
	};
}

function openQuestions(store: MemoryStore, kind: DeviceQuestionKind): DeviceQuestion[] {
	return listDeviceQuestions(store.db, store.actorId).filter((question) => question.kind === kind);
}

function listOpen(questions: DeviceQuestion[], kind: DeviceQuestionKind, json?: boolean): void {
	if (json) {
		console.log(JSON.stringify({ devices: questions.map(questionJson), count: questions.length }));
		return;
	}
	const { command, heading, otherHeading, none } = TEXT[kind];
	if (questions.length === 0) {
		p.log.success(none);
		return;
	}
	for (const [title, listed] of [
		[heading, questions.filter((question) => !listedApart(question))],
		[otherHeading, questions.filter(listedApart)],
	] as const)
		if (listed.length > 0) p.log.info(`${title}\n\n${listed.map(questionText).join("\n\n")}`);
	p.log.info(`${COMPARE}\nThen run \`codemem sync peers ${command} <device>\`.`);
}

/** The open question about the device with this ID, or else with this exact name. */
function questionAbout(questions: DeviceQuestion[], ref: string, none: string): DeviceQuestion {
	const byId = questions.find(({ deviceId }) => deviceId === ref);
	if (byId) return byId;
	const byName = questions.filter(({ name }) => name === ref);
	if (byName.length > 1)
		throw new DeviceQuestionRefusal(
			"ambiguous_peer",
			`More than one device is named ${printable(ref)}. Use the device ID.`,
		);
	if (!byName[0])
		throw new DeviceQuestionRefusal(
			"nothing_to_answer",
			questions.length === 0 ? none : `Nothing is open for ${printable(ref)}.`,
		);
	return byName[0];
}

const canAsk = () => process.stdin.isTTY === true && process.stderr.isTTY === true;

async function askPerson(question: DeviceQuestion): Promise<boolean> {
	const takeBack = listedApart(question)
		? `\nTo take back a wrong answer, run \`codemem sync peers remove ${printable(question.deviceId)}\`. That doesn't undo what it already changed.`
		: "";
	p.log.message(`${questionText(question)}\n${COMPARE}${takeBack}`, { output: process.stderr });
	const answer = await p.confirm({
		message: TEXT[question.kind].prompt(labelOf(question)),
		initialValue: false,
		output: process.stderr,
	});
	return answer === true;
}

/**
 * Whether the person agreed. Without a prompt, the options name the key they checked and the revision
 * of the question they saw, which covers the earlier keys and the pairing.
 */
async function agreed(question: DeviceQuestion, opts: DeviceQuestionOptions): Promise<boolean> {
	if (opts.key !== undefined && opts.revision !== undefined) {
		if (opts.key.trim() !== question.fingerprint)
			throw new DeviceQuestionRefusal(
				"key_mismatch",
				`--key isn't the fingerprint of this device. Nothing changed.\n${questionText(question)}`,
			);
		if (opts.revision.trim() === question.revision) return true;
		throw new DeviceQuestionRefusal(
			"device_changed",
			"The question changed since the list showed that revision. Nothing was stored. List the open questions again.",
		);
	}
	const named = opts.key !== undefined || opts.revision !== undefined;
	if (named || opts.json || !canAsk())
		throw new DeviceQuestionRefusal(
			"key_required",
			`To answer without a prompt, pass the fingerprint you checked with --key and the revision with --revision. Without a device, --json lists both.\n${questionText(question)}`,
			2,
		);
	return askPerson(question);
}

function storeAnswer(store: MemoryStore, question: DeviceQuestion): void {
	// The question is compared again in the write, so one that changed since it was shown is refused.
	if (!answerDeviceQuestion(store.db, question.revision, store.actorId))
		throw new DeviceQuestionRefusal(
			"device_changed",
			"The question changed in the meantime. Nothing was stored. Run the command again.",
		);
}

async function answerOne(
	store: MemoryStore,
	question: DeviceQuestion,
	opts: DeviceQuestionOptions,
): Promise<void> {
	if (!(await agreed(question, opts))) {
		p.log.info("Nothing changed.", { output: process.stderr });
		return;
	}
	storeAnswer(store, question);
	if (opts.json) console.log(JSON.stringify({ ok: true, ...questionJson(question) }));
	else p.log.success(TEXT[question.kind].done(labelOf(question)));
	if (!opts.json && listedApart(question)) p.log.info("Answer on your other devices too.");
}

function reportFailure(opts: DeviceQuestionOptions, error: unknown): void {
	const refusal =
		error instanceof DeviceQuestionRefusal
			? error
			: new DeviceQuestionRefusal(
					"device_question_failed",
					error instanceof Error ? error.message : String(error),
				);
	if (opts.json) {
		emitJsonError(refusal.code, refusal.message, refusal.exitCode);
		return;
	}
	p.log.error(refusal.message);
	process.exitCode = refusal.exitCode;
}

async function run(
	kind: DeviceQuestionKind,
	ref: string | undefined,
	opts: DeviceQuestionOptions,
): Promise<void> {
	let store: MemoryStore | null = null;
	try {
		store = new MemoryStore(resolveDbPath(resolveDbOpt(opts)));
		const questions = openQuestions(store, kind);
		if (ref === undefined) listOpen(questions, kind, opts.json);
		else await answerOne(store, questionAbout(questions, ref.trim(), TEXT[kind].none), opts);
	} catch (error) {
		reportFailure(opts, error);
	} finally {
		store?.close();
	}
}

function buildCommand(kind: DeviceQuestionKind): Command {
	const command = new Command(TEXT[kind].command)
		.configureHelp(helpStyle)
		.description(TEXT[kind].description)
		.argument("[device]", "device ID or exact name; without it, list the open questions")
		.option("--key <fingerprint>", "the fingerprint you checked, to answer without a prompt")
		.option("--revision <revision>", "with --key, the revision that the list with --json shows");
	addDbOption(command);
	addJsonOption(command);
	return command.action((ref: string | undefined, opts: DeviceQuestionOptions) =>
		run(kind, ref, opts),
	);
}

export function buildDeviceQuestionCommands(): Command[] {
	return [buildCommand("confirm_own_device"), buildCommand("approve_key")];
}

/** The question about a changed key that pairing leaves open, or null. */
export function changedKeyOf(store: MemoryStore, deviceId: string): DeviceQuestion | null {
	const open = openQuestions(store, "approve_key");
	return open.find((question) => question.deviceId === deviceId) ?? null;
}

/** Asks after a pairing whether the device's new key is right, or says how to answer later. */
export async function askAboutChangedKey(
	store: MemoryStore,
	question: DeviceQuestion,
): Promise<void> {
	const label = labelOf(question);
	p.log.warn(`${label} had another key before. Pairing doesn't approve the new one.`);
	if (canAsk() && (await askPerson(question))) {
		storeAnswer(store, question);
		p.log.success(TEXT.approve_key.done(label));
		return;
	}
	p.log.info(`To approve it later, run \`codemem sync peers approve-key\`.`);
}
