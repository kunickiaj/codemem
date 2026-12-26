import { useEffect, useRef, useState } from "preact/hooks";
import {
	answerDeviceQuestion,
	type DeviceQuestion,
	loadDeviceQuestions,
} from "../lib/api/device-questions";
import { openSyncConfirmDialog } from "./sync/sync-dialogs";

export interface DeviceQuestionsApi {
	load: () => Promise<DeviceQuestion[]>;
	answer: (question: DeviceQuestion) => Promise<void>;
	confirm: typeof openSyncConfirmDialog;
}

const defaultApi: DeviceQuestionsApi = {
	load: loadDeviceQuestions,
	answer: answerDeviceQuestion,
	confirm: openSyncConfirmDialog,
};

/** The other device chose this text. Control and direction characters could reorder what follows. */
const shownText = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, " ");
const nameOf = ({ name, device_id }: DeviceQuestion) => shownText(name || device_id);

/** The device ID and keys that an answer is about. */
function detailsOf(question: DeviceQuestion): string[] {
	const label = question.kind === "approve_key" ? "New fingerprint" : "Fingerprint";
	return [
		`Device ID ${shownText(question.device_id)}`,
		...question.earlier_fingerprints.map((earlier) => `Earlier fingerprint ${earlier}`),
		`${label} ${question.fingerprint}`,
	];
}

const COMPARE =
	"On that device, codemem sync pair --payload-only prints its fingerprint. Compare all of it with the one below.";

function dialogFor(question: DeviceQuestion) {
	const name = nameOf(question);
	const shared = {
		cancelLabel: "Cancel",
		autoFocusAction: "cancel",
		details: detailsOf(question),
	} as const;
	if (question.kind === "confirm_own_device")
		return {
			...shared,
			title: `Is ${name} your device?`,
			description: `Confirm only a device that you use yourself. ${COMPARE}`,
			confirmLabel: "Yes, it's my device",
		};
	return {
		...shared,
		title: `Approve the new key of ${name}?`,
		description: `Ask the person who uses this device first. Another device could have taken its place. ${COMPARE}`,
		confirmLabel: "Approve new key",
	};
}

/** The open questions. They are read again whenever Devices reloads, and after each answer. */
function useQuestions(api: DeviceQuestionsApi, revision: number) {
	const [questions, setQuestions] = useState<DeviceQuestion[]>([]);
	const [failed, setFailed] = useState(false);
	const [reloads, setReloads] = useState(0);
	useEffect(() => {
		let current = true;
		void api.load().then(
			(loaded) => {
				if (!current) return;
				setQuestions(loaded);
				setFailed(false);
			},
			() => {
				if (current) setFailed(true);
			},
		);
		return () => {
			current = false;
		};
	}, [api, revision, reloads]);
	return { questions, failed, reload: () => setReloads((count) => count + 1) };
}

function useAnswer(api: DeviceQuestionsApi, reload: () => void) {
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	const statusRef = useRef<HTMLParagraphElement>(null);
	async function answer(question: DeviceQuestion) {
		if (busy || !(await api.confirm(dialogFor(question)))) return;
		setBusy(true);
		try {
			await api.answer(question);
			const done = question.kind === "approve_key" ? "Approved the new key of" : "Confirmed";
			setMessage(`${done} ${nameOf(question)}.`);
		} catch (error) {
			setMessage(error instanceof Error ? error.message : "The answer wasn't stored. Try again.");
		} finally {
			setBusy(false);
			reload();
			// The answered row is gone, so its button can't keep the focus.
			statusRef.current?.focus();
		}
	}
	return { answer, busy, message, statusRef };
}

function QuestionRow({
	busy,
	onAnswer,
	question,
}: {
	busy: boolean;
	onAnswer: (question: DeviceQuestion) => void;
	question: DeviceQuestion;
}) {
	const name = nameOf(question);
	const keyChanged = question.kind === "approve_key";
	return (
		<li className="devices-join-request">
			<div className="devices-join-request-identity">
				<strong>{name}</strong>
				<span className="small">
					{keyChanged ? "This device has another key than before." : "Assigned to you."}
				</span>
				<details className="device-sync-details">
					<summary>Device details</summary>
					{detailsOf(question).map((detail) => (
						<div className="small" key={detail}>
							{detail}
						</div>
					))}
				</details>
			</div>
			<div className="devices-join-request-actions">
				<button
					aria-label={keyChanged ? `Review the new key of ${name}` : `Confirm ${name} is yours`}
					className="settings-button"
					disabled={busy}
					onClick={() => onAnswer(question)}
					type="button"
				>
					{keyChanged ? "Review new key…" : "Confirm…"}
				</button>
			</div>
		</li>
	);
}

/** Asks what only a person can answer about paired devices. Shows nothing when nothing is open. */
export function DeviceQuestions({
	api = defaultApi,
	revision,
}: {
	api?: DeviceQuestionsApi;
	revision: number;
}) {
	const { questions, failed, reload } = useQuestions(api, revision);
	const { answer, busy, message, statusRef } = useAnswer(api, reload);
	if (questions.length === 0 && !message && !failed) return null;
	return (
		<section aria-labelledby="devices-questions-heading" className="devices-join-requests">
			<h3 id="devices-questions-heading">Confirm devices</h3>
			<p>
				codemem will use your answers to check who wrote the memories this device receives. Sync
				doesn't change yet. If a device isn't yours, change its Identity below.
			</p>
			<p
				aria-live="polite"
				className="devices-join-requests-status"
				ref={statusRef}
				role="status"
				tabIndex={-1}
			>
				{message}
			</p>
			{failed ? (
				<p>
					The devices to confirm could not be loaded.{" "}
					<button className="settings-button" onClick={reload} type="button">
						Retry
					</button>
				</p>
			) : null}
			{questions.length > 0 ? (
				<ul className="devices-join-requests-list">
					{questions.map((question) => (
						<QuestionRow
							busy={busy}
							key={`${question.kind}:${question.device_id}`}
							onAnswer={(asked) => void answer(asked)}
							question={question}
						/>
					))}
				</ul>
			) : null}
		</section>
	);
}
