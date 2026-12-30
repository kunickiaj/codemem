import { useLayoutEffect, useState } from "preact/hooks";
import { type LearningDetail, learningDetail, learningPreferences } from "../lib/api/learning";
import { useLearningRequest } from "./learning-request";
import { ScopeList } from "./learning-view";

function eligibleOrigin(claim: LearningDetail["claims"][number], from: string) {
	if (!claim.generatedFromConfirmation) return claim.scope?.projectKey === null;
	return (
		claim.scope?.projectKey === from &&
		claim.evidence.length === 0 &&
		["correction", "explicit_request"].includes(claim.source.origin)
	);
}

// A generated lesson needs a separate decision for this simulation. Its
// stored project restriction still applies to every retrieval request.
export function transferableClaim(
	{ state, claims, channel, approvalToken }: LearningDetail,
	from: string,
) {
	if (
		channel !== "review" ||
		state.status !== "approved" ||
		!approvalToken ||
		state.approvalNeedsRefresh
	)
		return null;
	if (state.correction !== null || state.scope !== null || claims.length !== 1) return null;
	const [claim] = claims;
	if (claim?.role !== "supports" || claim.evidence.some((item) => item.role !== "supports"))
		return null;
	const { scope, source } = claim;
	if (!scope || scope.branch !== null || !eligibleOrigin(claim, from)) return null;
	if (
		!scope.taskKey?.trim() ||
		!scope.tool?.trim() ||
		!scope.toolVersion?.trim() ||
		!scope.environment?.trim()
	)
		return null;
	const now = Date.now();
	if (
		now < Date.parse(scope.validFrom) ||
		(scope.validUntil && now >= Date.parse(scope.validUntil))
	)
		return null;
	return { scope, source };
}

type Props = {
	from: string;
	owner: string;
	detail: LearningDetail;
	claim: NonNullable<ReturnType<typeof transferableClaim>>;
	projects: ReadonlyMap<string, string>;
	reload: (signal: AbortSignal) => Promise<Map<string, string>>;
};

async function current({ from, detail, owner, reload }: Props, to: string, signal: AbortSignal) {
	const [projects, fresh] = await Promise.all([
		reload(signal),
		learningDetail(from, { kind: "detail", displayRevision: detail.displayRevision }, signal),
	]);
	const prefs = await learningPreferences({ operation: { kind: "preferences" } }, signal);
	return (
		from !== to &&
		projects.has(from) &&
		projects.has(to) &&
		prefs.ownerBinding === owner &&
		!!transferableClaim(fresh, from) &&
		JSON.stringify(fresh) === JSON.stringify(detail)
	);
}

type Stage = "off" | "scopePreview" | "applicable" | "preview" | "confirmed";

function nextStep(stage: Stage, local: boolean) {
	switch (stage) {
		case "off":
			if (local) return { label: "Preview applicability", next: "scopePreview" } as const;
			return { label: "Preview comparison", next: "preview" } as const;
		case "scopePreview":
			return { label: "Confirm applicability", next: "applicable" } as const;
		case "applicable":
			return { label: "Preview comparison", next: "preview" } as const;
		case "preview":
			return { label: "Confirm for this comparison", next: "confirmed" } as const;
	}
}

function useComparison(props: Props, to: string) {
	const [stage, set] = useState<Stage>("off");
	const local = props.claim.scope.projectKey !== null;
	const step = nextStep(stage, local);
	const { busy, run, message } = useLearningRequest(
		() => "Could not verify this comparison. Refresh Learning and review the lesson again.",
	);
	function advance() {
		if (!to || !step || message) return;
		void run(async (signal) => {
			if (!(await current(props, to, signal))) throw new Error("Stale comparison");
			return () => set(step.next);
		});
	}
	return {
		stage,
		busy,
		message,
		advance,
		step,
		local,
		reset: () => set("off"),
		withdrawConsent: () => set(local ? "applicable" : "off"),
	};
}

function useExpired(until: string | null) {
	const [expired, setExpired] = useState(false);
	useLayoutEffect(() => {
		if (!until) return;
		let timer: number;
		function check() {
			const remaining = Date.parse(String(until)) - Date.now();
			if (remaining <= 0) setExpired(true);
			else timer = window.setTimeout(check, Math.min(remaining, 2147483647));
		}
		check();
		return () => window.clearTimeout(timer);
	}, [until]);
	return expired;
}

export function ShadowConsent(props: Props) {
	const [destination, select] = useState("");
	const to = props.projects.has(destination) ? destination : "";
	useLayoutEffect(() => {
		if (destination !== to) select("");
	}, [destination, to]);
	if (useExpired(props.claim.scope.validUntil))
		return <p role="status">This lesson expired. Refresh Learning.</p>;
	// Losing a destination must also cancel any outstanding confirmation.
	return (
		<Comparison
			key={destination === to ? "available" : "lost"}
			{...props}
			to={to}
			select={select}
		/>
	);
}

function Comparison(props: Props & { to: string; select: (id: string) => void }) {
	const {
		from,
		projects,
		to,
		select,
		claim: { scope, source },
	} = props;
	const comparison = useComparison(props, to);
	const { stage, busy, local, message } = comparison;
	const active = !message && stage !== "off";
	return (
		<section className="learning-claim" aria-labelledby="comparison-title">
			<h3 id="comparison-title">Cross-project comparison</h3>
			<p>
				Only this view uses your consent. Leaving the lesson ends it. Nothing is shared or added to
				live recall.
			</p>
			<label>
				Destination project{" "}
				<select
					className="native-select"
					name="destination"
					value={to}
					disabled={busy || active || !!message}
					onChange={(event) => {
						if (!event.currentTarget.disabled) select(event.currentTarget.value);
					}}
				>
					<option value="">Select a destination</option>
					{Array.from(
						projects,
						([id, label]) =>
							id !== from && (
								<option key={id} value={id}>
									{label} · {id}
								</option>
							),
					)}
				</select>
			</label>
			{local && (
				<p>
					This lesson is limited to its source project. Decide whether it would also apply to the
					destination under the same conditions. Comparison consent is separate.
				</p>
			)}
			{active && (
				<figure className="learning-passage">
					<figcaption>
						From <bdi>{from}</bdi> to <bdi>{to}</bdi> · Memory {source.memoryId}, revision{" "}
						{source.memoryRev}
					</figcaption>
					<blockquote>{source.excerpt}</blockquote>
					<ScopeList scope={scope} />
					<p>
						Valid from {scope.validFrom}
						{scope.validUntil ? ` until ${scope.validUntil}` : " with no expiry"}
					</p>
				</figure>
			)}
			<div role="status">
				{local && active && stage !== "scopePreview" && (
					<p>Applicability confirmed for this destination only.</p>
				)}
				<ComparisonStatus stage={stage} to={to} excerpt={source.excerpt} />
			</div>
			<ComparisonActions {...comparison} to={to} />
		</section>
	);
}

function ComparisonStatus({ stage, to, excerpt }: { stage: Stage; to: string; excerpt: string }) {
	if (stage !== "confirmed") return <p>Comparison excludes this passage.</p>;
	return (
		<figure className="learning-passage">
			<figcaption>
				Simulated addition to <bdi>{to}</bdi> if all conditions match
			</figcaption>
			<blockquote>{excerpt}</blockquote>
		</figure>
	);
}

function ComparisonActions({
	stage,
	busy,
	local,
	advance,
	reset,
	withdrawConsent,
	step,
	to,
	message,
}: ReturnType<typeof useComparison> & { to: string }) {
	if (message) return <p role="alert">{message}</p>;
	const confirmed = stage === "confirmed";
	return (
		<div className="section-actions">
			{step && (
				<button type="button" className="settings-button" disabled={busy || !to} onClick={advance}>
					{step.label}
				</button>
			)}
			{(stage === "preview" || confirmed) && (
				<button
					type="button"
					className={confirmed ? "settings-button danger" : "settings-button"}
					disabled={busy}
					onClick={withdrawConsent}
				>
					{confirmed ? "Revoke consent" : "Cancel comparison"}
				</button>
			)}
			{local && stage !== "off" && (
				<button
					type="button"
					className={stage === "scopePreview" ? "settings-button" : "settings-button danger"}
					disabled={busy}
					onClick={reset}
				>
					{stage === "scopePreview" ? "Cancel applicability" : "Revoke applicability"}
				</button>
			)}
		</div>
	);
}
