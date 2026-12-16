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

export class LearningPreferenceControls {
	private read: Request | null = null;
	private write: Request | null = null;
	private snapshot: LearningPreferences | null = null;
	private message = "";
	private writeOutcome = "";

	constructor(private repaint: () => void) {}

	get ownerBinding() {
		return this.snapshot?.ownerBinding;
	}

	clear() {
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
			this.message = slot === "write" ? "Preference saved." : "";
		} catch (error) {
			if (this[slot] !== request || (parent?.aborted && !isReadTimeout(parent.reason))) return;
			this.snapshot = null;
			if (slot === "write" && error instanceof AccountRequestError && error.status === 409) {
				changedOwner = true;
				this.message = "";
				this.writeOutcome = "The local owner changed. Your preference was not saved.";
			} else this.message = "Could not check delivery preferences. Refresh Learning to try again.";
		} finally {
			request.dispose();
			if (this[slot] === request) {
				this[slot] = null;
				this.repaint();
				if (changedOwner) void this.refresh();
			}
		}
	}

	private change(channel: DeliveryChannel, checked: boolean, ownerBinding: string) {
		if (this.write || this.snapshot?.ownerBinding !== ownerBinding) return;
		this.cancelRead();
		const request = createReadDeadline();
		this.write = request;
		this.writeOutcome = "";
		this.message = "Saving preference…";
		this.repaint();
		void this.load("write", request, {
			kind: "setPreference",
			channel,
			enabled: checked,
			ownerBinding,
		});
	}

	view() {
		const { snapshot, write } = this;
		return (
			<fieldset className="learning-preferences" aria-describedby="learning-preference-help">
				<legend>Delivery preferences</legend>
				<p id="learning-preference-help">
					These settings are for the local owner across projects. They start muted and do not enable
					notifications or agent prompts.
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
										if (snapshot && !write) this.change(channel, checked, snapshot.ownerBinding);
									}}
								/>
								{LABELS[channel]}
							</label>
						);
					})}
				</div>
				<p role="status">
					{[this.writeOutcome, this.message || (!snapshot && "Checking delivery preferences…")]
						.filter(Boolean)
						.join(" ")}
				</p>
			</fieldset>
		);
	}
}
