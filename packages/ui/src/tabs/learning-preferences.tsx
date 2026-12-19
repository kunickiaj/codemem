import { createRef } from "preact";
import { AccountRequestError } from "../lib/api/account";
import {
	DELIVERY_CHANNELS,
	type DeliveryChannel,
	type LearningPreferenceRequest,
	type LearningPreferences,
	learningPreferences,
} from "../lib/api/learning";
import { createReadDeadline, isReadTimeout, waitForAbort } from "../lib/read-request";

const LABELS: Record<DeliveryChannel, string> = {
	question: "Questions",
	notice: "Notices",
	digest: "Digests",
};
type Request = ReturnType<typeof createReadDeadline>;
type Operation = LearningPreferenceRequest["operation"];
function successMessage(operation: Operation) {
	if (operation.kind === "setCorrections")
		return operation.enabled ? "Automatic corrections allowed." : "Automatic corrections are off.";
	if (operation.kind === "setComparisonLimit") return "Daily comparison limit saved.";
	if (operation.kind === "preferences") return "";
	if (operation.kind === "setPreference") return "Preference saved.";
	return operation.enabled ? "Adaptive learning is on." : "Adaptive learning is off.";
}

function staleMessage(operation: Operation) {
	if (operation.kind === "setCorrections")
		return "Correction preferences changed. Check the current setting and try again.";
	if (operation.kind === "setComparisonLimit")
		return "Preferences changed. Check the current limit and try again.";
	return operation.kind === "setAdaptive"
		? "Adaptive learning changed. Your preference was not saved."
		: "The local owner changed. Your preference was not saved.";
}

export class LearningPreferenceControls {
	private read: Request | null = null;
	private write: (Request & { kind: Exclude<Operation["kind"], "preferences"> }) | null = null;
	private snapshot: LearningPreferences | null = null;
	private message = "";
	private writeOutcome = "";
	private adaptive = createRef<HTMLInputElement>();
	private status = createRef<HTMLParagraphElement>();
	private returnToAdaptive = false;

	constructor(private repaint: () => void) {}

	get ownerBinding() {
		return this.snapshot?.ownerBinding;
	}

	get noticeOwner() {
		return this.snapshot?.noticeOwner ?? this.ownerBinding;
	}

	get standingBinding() {
		const adaptive = this.snapshot?.adaptive;
		return adaptive?.enabled && this.write?.kind !== "setAdaptive" ? adaptive.binding : undefined;
	}

	get comparisonBinding() {
		return this.snapshot?.adaptive?.subscription ? this.standingBinding : undefined;
	}

	clear() {
		this.returnToAdaptive = false;
		this.cancelRead();
		this.write?.abort();
		this.write?.dispose();
		this.write = null;
		this.snapshot = null;
		this.message = "";
		this.writeOutcome = "";
	}

	private cancelRead() {
		this.read?.abort();
		this.read?.dispose();
		this.read = null;
	}

	refresh(parent?: AbortSignal, { reset = false }: { reset?: boolean } = {}) {
		if (this.write || parent?.aborted) return Promise.resolve();
		this.cancelRead();
		if (reset) {
			this.snapshot = null;
			this.message = "";
			this.writeOutcome = "";
		}
		const request = createReadDeadline(undefined, parent);
		this.read = request;
		return this.load("read", request, { kind: "preferences" }, parent);
	}

	private async load(
		slot: "read" | "write",
		request: Request,
		operation: Operation,
		parent?: AbortSignal,
	) {
		let changedOwner = false;
		try {
			const snapshot = await waitForAbort(
				learningPreferences({ operation }, request.signal),
				request.signal,
			);
			if (this[slot] !== request) return;
			request.signal.throwIfAborted();
			this.snapshot = snapshot;
			this.message = successMessage(operation);
		} catch (error) {
			if (this[slot] !== request || (parent?.aborted && !isReadTimeout(parent.reason))) return;
			this.snapshot = null;
			if (slot === "write" && error instanceof AccountRequestError && error.status === 409) {
				changedOwner = true;
				this.message = "";
				this.writeOutcome = staleMessage(operation);
			} else this.message = "Could not check learning preferences. Refresh Learning to try again.";
		} finally {
			request.dispose();
			if (this[slot] === request) {
				this[slot] = null;
				this.repaintPreferences();
				if (changedOwner) void this.refresh();
			}
		}
	}

	private repaintPreferences() {
		// An unknown owner removes the switch. Keep the keyboard on the failure message
		// until a fresh switch is available or the user moves elsewhere.
		const losingSwitch =
			!this.snapshot?.adaptive && document.activeElement === this.adaptive.current;
		this.repaint();
		if (losingSwitch) {
			this.returnToAdaptive = true;
			this.status.current?.focus();
		} else if (this.returnToAdaptive && document.activeElement === this.status.current) {
			this.adaptive.current?.focus();
		}
	}

	private change(
		snapshot: LearningPreferences,
		operation: Exclude<Operation, { kind: "preferences" }>,
	) {
		if (this.write || this.snapshot !== snapshot) return;
		this.cancelRead();
		const request = { ...createReadDeadline(), kind: operation.kind };
		this.write = request;
		this.writeOutcome = "";
		this.message =
			operation.kind === "setAdaptive" ? "Saving adaptive learning…" : "Saving preference…";
		this.repaint();
		void this.load("write", request, operation);
	}

	private budgetControl(snapshot: LearningPreferences) {
		const budget = snapshot.budget;
		if (!budget) return null;
		const { binding, attempts, limit, clockPaused } = budget;
		const remaining = Math.max(0, limit - attempts);
		return (
			<form
				className="learning-preferences"
				onSubmit={(event) => {
					event.preventDefault();
					const input = event.currentTarget.querySelector("input");
					if (!input?.reportValidity()) return;
					this.change(snapshot, {
						kind: "setComparisonLimit",
						binding,
						limit: input.valueAsNumber,
					});
				}}
			>
				<div className="learning-channel-options">
					<label>
						Daily comparison limit{" "}
						<input
							key={binding}
							type="number"
							required
							min={0}
							max={10000}
							step={1}
							defaultValue={limit}
							disabled={!!this.write}
							aria-describedby="comparison-usage"
						/>
					</label>
					<button type="submit" disabled={!!this.write}>
						Save limit
					</button>
				</div>
				<p id="comparison-usage">
					{clockPaused ? (
						<strong>Comparisons paused. Check your device date.</strong>
					) : (
						<strong>
							{attempts} used today · {remaining} remaining.
						</strong>
					)}{" "}
					All projects share this limit. Retries count. Set 0 to pause background comparisons. The
					count resets at local midnight.
				</p>
			</form>
		);
	}

	private correctionChoice(
		{ reviewed, enabled }: { reviewed: boolean; enabled: boolean },
		toggle: () => void,
	) {
		if (reviewed)
			return (
				<label>
					<input
						type="checkbox"
						role="switch"
						checked={enabled}
						aria-checked={enabled}
						aria-describedby="correction-help"
						disabled={!!this.write}
						onChange={(event) => {
							event.currentTarget.checked = enabled;
							toggle();
						}}
					/>
					Replace outdated guidance
				</label>
			);
		return (
			<div>
				<p>
					<strong>Example · GitHub Actions</strong>
				</p>
				<p>Before: The shards job can fail without blocking CI.</p>
				<p>After: The shards job must pass.</p>
				<p>
					Evidence: <code>continue-on-error</code> changed from <code>true</code> to{" "}
					<code>false</code> in the same workflow.
				</p>
			</div>
		);
	}

	private correctionControl(snapshot: LearningPreferences) {
		const permission = snapshot.adaptive?.corrections;
		if (!permission) return null;
		const { binding, enabled, reviewed } = permission;
		const toggle = () =>
			this.change(snapshot, { kind: "setCorrections", binding, enabled: !enabled });
		return (
			<fieldset className="learning-preferences">
				<legend>Automatic corrections</legend>
				{this.correctionChoice(permission, toggle)}
				<p id="correction-help">
					Allow OpenCode to replace outdated guidance with a newer fact verified in the same
					repository. This applies across projects on this device. Original memories are preserved.
				</p>
				{!reviewed && (
					<button
						type="button"
						aria-describedby="correction-help"
						disabled={!!this.write}
						onClick={toggle}
					>
						Allow automatic corrections
					</button>
				)}
				<p>
					This saves permission for compatible OpenCode sessions. The installed plugin still uses
					ordinary recall. Withdrawing permission won’t remove earlier messages or summaries.
				</p>
			</fieldset>
		);
	}

	private adaptiveControl() {
		const snapshot = this.snapshot;
		const preference = snapshot?.adaptive;
		if (!snapshot || !preference) return null;
		const subscription = preference.subscription;
		const provider = subscription?.provider === "claude" ? "Claude" : "Codex";
		return (
			<div className="learning-preferences">
				<label>
					<input
						ref={this.adaptive}
						type="checkbox"
						role="switch"
						checked={preference.enabled}
						aria-checked={preference.enabled}
						aria-describedby="adaptive-help"
						aria-disabled={!!this.write}
						onClick={(event) => {
							if (this.write) event.preventDefault();
						}}
						onChange={(event) => {
							event.currentTarget.checked = preference.enabled;
							this.change(snapshot, {
								kind: "setAdaptive",
								enabled: !preference.enabled,
								binding: preference.binding,
								...(subscription?.consent && { consent: subscription.consent }),
							});
						}}
					/>
					Adaptive learning
				</label>
				<p id="adaptive-help">
					{preference.discoveryPaused && (
						<strong>
							Discovery is paused. Turn adaptive learning off and back on to resume with your
							current identity.{" "}
						</strong>
					)}
					{preference.comparisonPaused && (
						<strong>Background comparisons are paused. Check your observer settings. </strong>
					)}
					{subscription ? (
						<>
							Allow codemem to send pairs of new observations from the same repository to your{" "}
							{provider} subscription ({subscription.model}) for background comparisons. codemem
							checks each repository separately and only uses observations created after opt-in.{" "}
						</>
					) : (
						<>
							Find new observations locally across projects and prepare lessons from evidence you
							confirm.{" "}
						</>
					)}
					Turning this off clears correction permission and keeps your reviews and decisions. If you
					turn it back on, you’ll need to reconfirm standing instructions. Compaction can keep
					earlier guidance in a summary. Start a new session if it gets in the way.
				</p>
			</div>
		);
	}

	view() {
		const { snapshot, write } = this;
		return (
			<>
				{this.adaptiveControl()}
				{snapshot && this.correctionControl(snapshot)}
				{snapshot && this.budgetControl(snapshot)}
				<fieldset className="learning-preferences" aria-describedby="learning-preference-help">
					<legend>Delivery preferences</legend>
					<p id="learning-preference-help">
						These settings are for the local owner across projects. They start muted and do not
						enable notifications or agent prompts.
					</p>
					<div className="learning-channel-options">
						{DELIVERY_CHANNELS.map((channel) => {
							const enabled = snapshot?.enabledChannels.includes(channel) ?? false;
							const unavailable = !snapshot || !!write;
							return (
								<label key={channel}>
									<input
										type="checkbox"
										aria-disabled={unavailable}
										checked={enabled}
										onClick={(event) => {
											if (unavailable) event.preventDefault();
										}}
										onChange={(event) => {
											const checked = event.currentTarget.checked;
											event.currentTarget.checked = enabled;
											if (snapshot && !write)
												this.change(snapshot, {
													kind: "setPreference",
													channel,
													enabled: checked,
													ownerBinding: snapshot.ownerBinding,
												});
										}}
									/>
									{LABELS[channel]}
								</label>
							);
						})}
					</div>
				</fieldset>
				<p
					ref={this.status}
					id="learning-preference-status"
					role="status"
					tabIndex={-1}
					onBlur={() => {
						this.returnToAdaptive = false;
					}}
				>
					{[this.writeOutcome, this.message || (!snapshot && "Checking learning preferences…")]
						.filter(Boolean)
						.join(" ")}
				</p>
			</>
		);
	}
}
