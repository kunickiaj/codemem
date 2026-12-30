import { createRef } from "preact";
import { pushToast } from "../components/primitives/toast";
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
	if (operation.kind === "setPreference")
		return `Delivery preference saved: ${LABELS[operation.channel]}.`;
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
	private secondary = createRef<HTMLDetailsElement>();
	private draft?: { owner: string; open: boolean; binding?: string; limit?: string };
	private status = createRef<HTMLParagraphElement>();
	private returnToAdaptive = false;

	constructor(private repaint: () => void) {}

	get ownerBinding() {
		return this.snapshot?.ownerBinding;
	}

	get loading() {
		return !!this.read && !this.snapshot && !this.message && !this.writeOutcome;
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
		this.draft = undefined;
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
			// A manual refresh unmounts the controls while the owner is unknown.
			const panel = this.secondary.current;
			if (panel && this.snapshot) {
				this.draft = {
					owner: this.snapshot.ownerBinding,
					open: panel.open,
					binding: this.snapshot.budget?.binding,
					limit: panel.querySelector<HTMLInputElement>("#learning-limit")?.value,
				};
			}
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
			this.message = "";
			if (slot === "write") pushToast(successMessage(operation));
		} catch (error) {
			if (this[slot] !== request || (parent?.aborted && !isReadTimeout(parent.reason))) return;
			this.snapshot = null;
			if (slot === "write" && error instanceof AccountRequestError && error.status === 409) {
				changedOwner = true;
				this.message = "";
				this.writeOutcome = staleMessage(operation);
			} else
				this.message =
					"Could not check learning preferences. Reload settings before making changes.";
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
		this.restoreDraft();
		if (losingSwitch) {
			this.returnToAdaptive = true;
			this.status.current?.focus();
		} else if (this.returnToAdaptive && document.activeElement === this.status.current) {
			this.adaptive.current?.focus();
		}
	}

	private restoreDraft() {
		const draft = this.draft;
		this.draft = undefined;
		const panel = this.secondary.current;
		if (!draft || !panel || draft.owner !== this.snapshot?.ownerBinding) return;
		panel.open = draft.open;
		const limit = panel.querySelector<HTMLInputElement>("#learning-limit");
		if (limit && draft.limit !== undefined && draft.binding === this.snapshot.budget?.binding)
			limit.value = draft.limit;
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
		const { binding, limit } = budget;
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
				<div className="learning-setting-row">
					<h4>
						<label for="learning-limit">Daily comparison limit</label>
					</h4>
					<div className="learning-channel-options">
						<input
							id="learning-limit"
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
						<button className="settings-button settings-save" type="submit" disabled={!!this.write}>
							Save limit
						</button>
					</div>
				</div>
				<p>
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
				<label className="learning-toggle">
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
			<section className="learning-preferences" aria-labelledby="correction-heading">
				<h4 id="correction-heading">Automatic corrections</h4>
				{this.correctionChoice(permission, toggle)}
				<p id="correction-help">
					OpenCode can send your model a newer fact verified in the same repository instead of
					outdated guidance. This applies across projects on this device. Original memories are
					preserved.
				</p>
				{!reviewed && (
					<button
						className="settings-button"
						type="button"
						aria-describedby="correction-help"
						disabled={!!this.write}
						onClick={toggle}
					>
						Allow automatic corrections
					</button>
				)}
				<p>
					Turning this off takes effect the next time OpenCode retrieves memories. Prepared
					requests, earlier messages and summaries may still contain corrections.
				</p>
			</section>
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
				<h4>
					<label className="learning-toggle">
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
				</h4>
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
						<>Find new observations on this device and turn evidence you confirm into lessons.</>
					)}
				</p>
				<details className="learning-panel">
					<summary>What happens if I turn learning off?</summary>
					<p>
						Automatic corrections stop. Your reviews and decisions stay saved. If you turn learning
						back on, confirm your standing instructions again. Start a new session if an earlier
						summary still includes outdated guidance.
					</p>
				</details>
			</div>
		);
	}

	private deliveryControl() {
		const { snapshot, write } = this;
		return (
			<section className="learning-preferences" aria-labelledby="delivery-heading">
				<h4 id="delivery-heading">Delivery preferences</h4>
				<p id="learning-preference-help">
					Choose how you’d like to hear about new lessons. These choices are off by default.
					Notifications and agent questions aren’t available yet.
				</p>
				<div className="learning-channel-options">
					{DELIVERY_CHANNELS.map((channel) => {
						const enabled = snapshot?.enabledChannels.includes(channel) ?? false;
						const unavailable = !snapshot || !!write;
						return (
							<label key={channel}>
								<input
									className="cm-checkbox"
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
			</section>
		);
	}

	view(focusSettings: () => void) {
		const { snapshot } = this;
		const budget = snapshot?.budget;
		return (
			<>
				{this.adaptiveControl()}
				{snapshot && this.correctionControl(snapshot)}
				{budget && (
					<p id="comparison-usage" className="learning-hint">
						{budget.clockPaused ? (
							<strong>Comparisons paused. Check your device date.</strong>
						) : (
							<>
								Comparisons: {budget.attempts} used today ·{" "}
								{Math.max(0, budget.limit - budget.attempts)} remaining.
							</>
						)}
					</p>
				)}
				{!snapshot && this.message && (
					<button
						type="button"
						className="settings-button"
						onClick={() => {
							focusSettings();
							void this.refresh(undefined, { reset: true });
							this.repaint();
						}}
					>
						Reload settings
					</button>
				)}
				<p
					className="learning-hint"
					ref={this.status}
					id="learning-preference-status"
					role="status"
					tabIndex={-1}
					onBlur={() => {
						this.returnToAdaptive = false;
					}}
				>
					{[this.writeOutcome, this.message].filter(Boolean).join(" ")}
				</p>
				<details className="learning-panel" ref={this.secondary}>
					<summary>
						{budget ? "Comparison limit and delivery preferences" : "Delivery preferences"}
					</summary>
					{snapshot && this.budgetControl(snapshot)}
					{this.deliveryControl()}
				</details>
			</>
		);
	}
}
