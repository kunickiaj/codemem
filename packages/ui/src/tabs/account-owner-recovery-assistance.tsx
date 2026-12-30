import type { ComponentChildren } from "preact";
import { useId, useState } from "preact/hooks";
import { type RecoveryRequestCopy, useRecoveryRequestCopy } from "./account-owner-recovery-copy";
import {
	buildRecoverySupportRequest,
	type RecoverySelection,
	recoveryProfileKey,
} from "./account-owner-recovery-types";

export interface RecoveryAssistanceProps {
	selection: RecoverySelection;
	busy: boolean;
	onCopyRequest?: RecoveryRequestCopy;
	/** Dispatch only: the backend must verify the reply with fresh device-signed authority. */
	onImportReply?: (args: { selection: RecoverySelection; replyText: string }) => void;
	/** The owner and groups that an operator reply must match. */
	children?: ComponentChildren;
}

export function RecoveryAssistance(props: RecoveryAssistanceProps) {
	const id = useId();
	const [reply, setReply] = useState("");
	const [error, setError] = useState<string | null>(null);
	const request = buildRecoverySupportRequest(props.selection);
	const text = JSON.stringify(request, null, 2);
	const supportCopy = useRecoveryRequestCopy({
		key: recoveryProfileKey(props.selection.profile) + text,
		request,
		text,
		busy: props.busy,
		onCopy: props.onCopyRequest,
	});
	const { profile, existingOwnerId, groups } = props.selection;
	const replyTargetChosen = Boolean(existingOwnerId) && groups.length > 0;
	const importReply = () => {
		if (props.busy || !props.onImportReply) return;
		try {
			JSON.parse(reply);
		} catch {
			setError("The operator reply is not valid JSON. Correct it and try verifying again.");
			return;
		}
		setError(null);
		props.onImportReply({ selection: props.selection, replyText: reply });
	};
	return (
		<section aria-label="Operator assistance" className="account-owner-recovery-request">
			<p>
				Copy the support request and send it to them directly. It identifies your device and groups,
				so don't post it publicly. It has no admin secret or private key.
			</p>
			<dl>
				<dt>Coordinator</dt>
				<dd>{profile.coordinatorOrigin}</dd>
				<dt>Device</dt>
				<dd>{profile.deviceId}</dd>
				<dt>Key fingerprint</dt>
				<dd>{profile.fingerprint}</dd>
				<dt>Groups</dt>
				<dd>{profile.configuredGroups.join(", ")}</dd>
			</dl>
			{props.onCopyRequest ? (
				<button
					type="button"
					className="settings-save"
					disabled={props.busy || supportCopy.copying}
					onClick={supportCopy.copy}
				>
					Copy support request
				</button>
			) : null}
			{supportCopy.error ? <p role="alert">{supportCopy.error}</p> : null}
			{/* Opens after a failed copy, so the text can be selected by hand. */}
			<details open={supportCopy.error ? true : undefined}>
				<summary style={{ minHeight: 24 }}>Show the request text</summary>
				<label htmlFor={`${id}-request`}>Support request (no credentials)</label>
				<textarea id={`${id}-request`} className="settings-input" readOnly value={text} rows={10} />
			</details>
			<details>
				<summary style={{ minHeight: 24 }}>Enter an operator reply</summary>
				<p>
					Codemem checks the reply with the coordinator before saving the owner on this device.
					Don't paste credentials.
				</p>
				{props.children}
				<label htmlFor={`${id}-reply`}>Operator reply (JSON)</label>
				<textarea
					id={`${id}-reply`}
					className="settings-input"
					value={reply}
					rows={6}
					aria-invalid={error ? "true" : undefined}
					aria-describedby={error ? `${id}-error` : undefined}
					onInput={(event) => {
						setReply(event.currentTarget.value);
						setError(null);
					}}
				/>
				{error ? (
					<p id={`${id}-error`} role="alert">
						{error}
					</p>
				) : null}
				<button
					type="button"
					className="settings-button"
					disabled={props.busy || !replyTargetChosen || !reply.trim() || !props.onImportReply}
					onClick={importReply}
				>
					Verify operator reply
				</button>
			</details>
		</section>
	);
}
