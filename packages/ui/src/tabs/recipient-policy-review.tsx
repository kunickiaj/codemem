import { type Signal, signal } from "@preact/signals";
import { type RefObject, render } from "preact";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Chip } from "../components/primitives/chip";
import { NativeSelect } from "../components/primitives/native-select";
import { accessChangeRefusalMessage } from "../lib/access-change";
import * as api from "../lib/api";
import type {
	RecipientPolicyBlockedItemV1,
	RecipientPolicyReviewDecisionV1,
	RecipientPolicyReviewItemV1,
	RecipientPolicyReviewListV1,
	RecipientPolicyReviewOptionV1,
	RecipientPolicyReviewResolveRequestV1,
	RecipientPolicyReviewResolveResultV1,
} from "../lib/api/sync";
import { withoutUnavailableAdvice } from "../lib/unavailable-advice";
import { ProjectReviewList } from "./projects/ProjectReviewList";

const pendingReviewGroups = new Set<string>();
const pendingBlockedRepairs = new Set<string>();
const pendingStateEvents = new EventTarget();
const staleReviewItems = new Set<string>();
const MAX_BULK_REVIEW_ITEMS = 100;

/**
 * Each list's latest result. They live outside the components so a refresh that re-renders a
 * list, or removes the row that applied, keeps the message in the same live region.
 */
const surfaceStatus = { decisions: signal(""), optional: signal("") };

function setPendingEntry(entries: Set<string>, key: string, pending: boolean): void {
	if (pending) entries.add(key);
	else entries.delete(key);
	pendingStateEvents.dispatchEvent(new Event("change"));
}

function usePendingEntry(entries: Set<string>, key: string): boolean {
	const [pending, setPending] = useState(entries.has(key));
	useEffect(() => {
		const update = () => setPending(entries.has(key));
		pendingStateEvents.addEventListener("change", update);
		update();
		return () => pendingStateEvents.removeEventListener("change", update);
	}, [entries, key]);
	return pending;
}

function usePendingReviewGroupKeys(): Set<string> {
	const [keys, setKeys] = useState(() => new Set(pendingReviewGroups));
	useEffect(() => {
		const update = () => setKeys(new Set(pendingReviewGroups));
		pendingStateEvents.addEventListener("change", update);
		update();
		return () => pendingStateEvents.removeEventListener("change", update);
	}, []);
	return keys;
}

interface ReviewGroup {
	key: string;
	displayName: string;
	items: [RecipientPolicyReviewItemV1, ...RecipientPolicyReviewItemV1[]];
}

export interface RecipientPolicyReviewRenderOptions {
	isRepairAvailable?: (repair: RecipientPolicyBlockedItemV1["repair"]) => boolean;
	onRefresh?: () => Promise<void> | void;
	/** `trigger` is the control that asked, so an explanation can return focus to it. */
	onRepair?: (
		repair: RecipientPolicyBlockedItemV1["repair"],
		trigger: HTMLElement,
	) => Promise<void> | void;
}

function groupReviewItems(items: RecipientPolicyReviewItemV1[]): ReviewGroup[] {
	const groups = new Map<string, ReviewGroup>();
	for (const item of items) {
		const key = `${item.projectGroup.identity}\u0000${item.conditionCode}`;
		const existing = groups.get(key);
		if (existing) {
			existing.items.push(item);
			continue;
		}
		groups.set(key, { key, displayName: item.projectGroup.displayName, items: [item] });
	}
	return [...groups.values()];
}

function optionFor(
	item: RecipientPolicyReviewItemV1,
	decision: RecipientPolicyReviewDecisionV1,
): RecipientPolicyReviewOptionV1 | undefined {
	return item.options.find((option) => option.decision === decision);
}

function reviewOptionLabel(option: RecipientPolicyReviewOptionV1): string {
	switch (option.decision) {
		case "apply_recommendation":
			return "Acknowledge local Identity suggestion";
		case "keep_project_local":
			return "Record local preference (access unchanged)";
		case "reject_suggestion":
			return "Dismiss suggestion (setup unchanged)";
		default:
			return option.label;
	}
}

function uniqueValues(values: Array<{ id: string; label: string }>): string[] {
	return [...new Map(values.map((value) => [value.id, value.label])).values()];
}

function selectedOptions(
	group: ReviewGroup,
	decision: RecipientPolicyReviewDecisionV1,
): RecipientPolicyReviewOptionV1[] {
	return group.items.flatMap((item) => {
		const selected = optionFor(item, decision);
		return selected ? [selected] : [];
	});
}

function affectedMemoryCount(options: RecipientPolicyReviewOptionV1[]): number {
	const countsByProject = new Map<string, number>();
	for (const option of options) {
		for (const project of option.preview.projects) {
			const existing = countsByProject.get(project.canonicalIdentity) ?? 0;
			countsByProject.set(
				project.canonicalIdentity,
				Math.max(existing, option.preview.affectedMemoryCount),
			);
		}
	}
	return [...countsByProject.values()].reduce((total, count) => total + count, 0);
}

function previewValues(options: RecipientPolicyReviewOptionV1[]) {
	const projects = uniqueValues(
		options.flatMap((option) =>
			option.preview.projects.map((project) => ({
				id: project.canonicalIdentity,
				label: `${project.displayName} — ${project.canonicalIdentity}`,
			})),
		),
	);
	const devices = uniqueValues(
		options.flatMap((option) =>
			option.preview.effectiveDevices.map((device) => ({
				id: device.deviceId,
				label: `${device.displayName} (${device.assignment})`,
			})),
		),
	);
	return { devices, memoryCount: affectedMemoryCount(options), projects };
}

function countLabel(count: number, singular: string, plural = `${singular}s`): string {
	return `${count.toLocaleString()} ${count === 1 ? singular : plural}`;
}

function requiredInputGuidance(
	conditionCode: RecipientPolicyReviewItemV1["conditionCode"],
): string {
	if (conditionCode === "unassigned_effective_device") return "Set up Identity or devices first";
	return "Choose recipients first (Update sharing, below)";
}

interface ApplyResult {
	stale: boolean;
	failed: boolean;
}

async function applySingleDecision(
	request: RecipientPolicyReviewResolveRequestV1,
): Promise<ApplyResult> {
	try {
		await api.resolveRecipientPolicyReview(request);
		return { stale: false, failed: false };
	} catch (error) {
		if (!(error instanceof api.RecipientPolicyReviewStaleError)) throw error;
		staleReviewItems.add(request.reviewItemId);
		return { stale: true, failed: false };
	}
}

function includeBulkResult(current: ApplyResult, item: RecipientPolicyReviewResolveResultV1): void {
	if (item.status === "stale") {
		staleReviewItems.add(item.reviewItemId);
		current.stale = true;
		return;
	}
	if (item.status !== "applied") current.failed = true;
}

async function applyBulkDecisions(
	requests: RecipientPolicyReviewResolveRequestV1[],
): Promise<ApplyResult> {
	const aggregate = { failed: false, stale: false };
	for (let offset = 0; offset < requests.length; offset += MAX_BULK_REVIEW_ITEMS) {
		const batch = requests.slice(offset, offset + MAX_BULK_REVIEW_ITEMS);
		const result = await api.resolveRecipientPolicyReviewBulk(batch);
		for (const item of result.results) includeBulkResult(aggregate, item);
	}
	return aggregate;
}

async function applyGroupDecision(
	group: ReviewGroup,
	decision: RecipientPolicyReviewDecisionV1,
): Promise<ApplyResult> {
	const requests = requestsForGroup(group, decision);
	const firstRequest = requests[0];
	if (requests.length === 1 && firstRequest) return applySingleDecision(firstRequest);
	return applyBulkDecisions(requests);
}

function requestsForGroup(
	group: ReviewGroup,
	decision: RecipientPolicyReviewDecisionV1,
): RecipientPolicyReviewResolveRequestV1[] {
	return group.items.map((item) => ({
		decision,
		reviewItemId: item.reviewItemId,
		sourceFingerprint: item.sourceFingerprint,
	}));
}

function appliedGroupMessage(
	group: ReviewGroup,
	result: { stale: boolean; failed: boolean },
): string {
	if (result.failed) return "Some items did not update. Try again.";
	if (result.stale) return "Changed since loaded. Check the refreshed choices.";
	for (const item of group.items) staleReviewItems.delete(item.reviewItemId);
	return "Applied";
}

function errorMessage(error: unknown, fallback: string): string {
	return accessChangeRefusalMessage(error) ?? (error instanceof Error ? error.message : fallback);
}

function isDecisionBlocked(group: ReviewGroup, decision: RecipientPolicyReviewDecisionV1): boolean {
	const selected = selectedOptions(group, decision);
	return (
		selected.length !== group.items.length ||
		selected.some((option) => option.preview.requiresDecisionInput)
	);
}

function Preview({ options }: { options: RecipientPolicyReviewOptionV1[] }) {
	const { devices, memoryCount, projects } = previewValues(options);
	return (
		<div className="recipient-policy-preview">
			<strong>
				Review context: {countLabel(projects.length, "Project")} ·{" "}
				{countLabel(memoryCount, "memory", "memories")} · {countLabel(devices.length, "device")}
			</strong>
			<div className="recipient-policy-preview-list">
				<strong>Projects and paths</strong>
				<ul>
					{projects.map((project) => (
						<li key={project}>{project}</li>
					))}
				</ul>
			</div>
			{devices.length > 0 ? (
				<div className="recipient-policy-preview-list">
					<strong>Devices</strong>
					<ul>
						{devices.map((device) => (
							<li key={device}>{device}</li>
						))}
					</ul>
				</div>
			) : null}
		</div>
	);
}

async function refreshAfterApply(
	options: RecipientPolicyReviewRenderOptions,
	status: Signal<string>,
): Promise<void> {
	try {
		await options.onRefresh?.();
	} catch (error) {
		const refreshMessage = errorMessage(error, "Unable to refresh review items.");
		status.value = `${status.value} Refresh failed: ${refreshMessage}`;
	}
}

function useDecisionApplication(
	group: ReviewGroup,
	decisionRef: RefObject<RecipientPolicyReviewDecisionV1>,
	status: Signal<string>,
	options: RecipientPolicyReviewRenderOptions,
) {
	const pending = usePendingEntry(pendingReviewGroups, group.key);

	async function apply(): Promise<void> {
		const decision = decisionRef.current;
		if (pending || isDecisionBlocked(group, decision) || pendingReviewGroups.has(group.key)) return;
		setPendingEntry(pendingReviewGroups, group.key, true);
		status.value = "Applying…";
		try {
			try {
				const result = await applyGroupDecision(group, decision);
				status.value = appliedGroupMessage(group, result);
			} catch (error) {
				status.value = errorMessage(error, "Unable to apply decision. Try again.");
			}
			await refreshAfterApply(options, status);
		} finally {
			setPendingEntry(pendingReviewGroups, group.key, false);
		}
	}

	return { apply, pending };
}

function DecisionSummary({
	blocked,
	group,
	onSelectedChange,
	pending,
	selected,
	stale,
}: {
	blocked: boolean;
	group: ReviewGroup;
	onSelectedChange: (selected: boolean) => void;
	pending: boolean;
	selected: boolean;
	stale: boolean;
}) {
	const first = group.items[0];
	const selectionLabel = `Select ${group.displayName}: ${first.finding} (${first.projectGroup.identity})`;
	return (
		<div className="recipient-policy-review-summary">
			<div className="recipient-policy-review-name">
				<label className="recipient-policy-review-selection">
					<input
						aria-label={selectionLabel}
						checked={selected}
						disabled={pending || blocked}
						onChange={(event) => onSelectedChange(event.currentTarget.checked)}
						type="checkbox"
					/>
				</label>
				<strong>{group.displayName}</strong>
				{first.projectGroup.identity !== group.displayName ? (
					<span className="mono small recipient-policy-review-identity">
						{first.projectGroup.identity}
					</span>
				) : null}
			</div>
			{stale ? (
				<div className="small recipient-policy-review-meta">
					<Chip variant="badge" tone="badge-offline">
						Changed since loaded
					</Chip>
				</div>
			) : null}
		</div>
	);
}

interface DecisionControlsProps {
	applyButtonRef: RefObject<HTMLButtonElement>;
	blocked: boolean;
	decision: RecipientPolicyReviewDecisionV1;
	detailsId: string;
	detailsOpen: boolean;
	group: ReviewGroup;
	onApply: () => void;
	onDecisionChange: (decision: RecipientPolicyReviewDecisionV1) => void;
	onDetailsToggle: () => void;
	pending: boolean;
}

function DecisionControls(props: DecisionControlsProps) {
	return (
		<>
			<NativeSelect
				aria-label={`Review decision for ${props.group.displayName}`}
				className="recipient-policy-review-select"
				data-review-control="decision"
				disabled={props.pending}
				onChange={(event) =>
					props.onDecisionChange(event.currentTarget.value as RecipientPolicyReviewDecisionV1)
				}
				value={props.blocked ? "" : props.decision}
			>
				{props.blocked ? (
					<option disabled value="">
						Choose a review response
					</option>
				) : null}
				{props.group.items[0].options
					.filter((option) => !isDecisionBlocked(props.group, option.decision))
					.map((option) => (
						<option key={option.decision} value={option.decision}>
							{reviewOptionLabel(option)}
						</option>
					))}
			</NativeSelect>
			<div className="recipient-policy-review-actions">
				<button
					className="settings-save"
					data-review-control="apply"
					disabled={props.pending || props.blocked}
					onClick={props.onApply}
					ref={props.applyButtonRef}
					type="button"
				>
					{props.pending ? "Applying…" : "Apply"}
				</button>
				<button
					aria-controls={props.detailsId}
					aria-expanded={props.detailsOpen}
					className="settings-button"
					onClick={props.onDetailsToggle}
					type="button"
				>
					Review this suggestion
				</button>
			</div>
		</>
	);
}

function DecisionDetails({
	detailsId,
	group,
	open,
	requiresInput,
	selected,
	stale,
}: {
	detailsId: string;
	group: ReviewGroup;
	open: boolean;
	requiresInput: boolean;
	selected: RecipientPolicyReviewOptionV1[];
	stale: boolean;
}) {
	const first = group.items[0];
	return (
		<div className="settings-note recipient-policy-review-details" hidden={!open} id={detailsId}>
			<div>
				{first.finding} — {first.reason}
			</div>
			{stale ? <div>Changed since loaded. Check the refreshed choices.</div> : null}
			<div className="recipient-policy-deferred" hidden={!requiresInput}>
				{requiredInputGuidance(first.conditionCode)}
			</div>
			<Preview options={selected} />
		</div>
	);
}

function DecisionRow({
	decision,
	group,
	onDecisionChange,
	onSelectedChange,
	options,
	selected: rowSelected,
	status,
}: {
	decision: RecipientPolicyReviewDecisionV1;
	group: ReviewGroup;
	onDecisionChange: (decision: RecipientPolicyReviewDecisionV1) => void;
	onSelectedChange: (selected: boolean) => void;
	options: RecipientPolicyReviewRenderOptions;
	selected: boolean;
	status: Signal<string>;
}) {
	const detailsId = `recipient-policy-details-${useId()}`;
	const [detailsOpen, setDetailsOpen] = useState(false);
	const decisionRef = useRef(decision);
	const applyButtonRef = useRef<HTMLButtonElement>(null);
	decisionRef.current = decision;
	const selected = selectedOptions(group, decision);
	const { apply, pending } = useDecisionApplication(group, decisionRef, status, options);
	const blocked = isDecisionBlocked(group, decision);
	const requiresInput = selected.some((option) => option.preview.requiresDecisionInput);
	const stale = group.items.some((item) => staleReviewItems.has(item.reviewItemId));

	return (
		<article className="recipient-policy-review-item" data-review-group={group.key}>
			<DecisionSummary
				blocked={blocked}
				group={group}
				onSelectedChange={onSelectedChange}
				pending={pending}
				selected={rowSelected}
				stale={stale}
			/>
			<DecisionControls
				applyButtonRef={applyButtonRef}
				blocked={blocked}
				decision={decision}
				detailsId={detailsId}
				detailsOpen={detailsOpen}
				group={group}
				onApply={() => void apply()}
				onDecisionChange={(nextDecision) => {
					decisionRef.current = nextDecision;
					if (applyButtonRef.current) {
						applyButtonRef.current.disabled = isDecisionBlocked(group, nextDecision);
					}
					onDecisionChange(nextDecision);
				}}
				onDetailsToggle={() => setDetailsOpen((open) => !open)}
				pending={pending}
			/>
			<DecisionDetails
				detailsId={detailsId}
				group={group}
				open={detailsOpen}
				requiresInput={requiresInput}
				selected={selected}
				stale={stale}
			/>
		</article>
	);
}

interface BulkControlsProps {
	actionableCount: number;
	allSelected: boolean;
	applySelectedBlocked: boolean;
	applying: boolean;
	onApplySelected: () => void;
	onSelectAll: (selected: boolean) => void;
	selectedCount: number;
}

function BulkControls(props: BulkControlsProps) {
	const selectAllRef = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (!selectAllRef.current) return;
		selectAllRef.current.indeterminate = props.selectedCount > 0 && !props.allSelected;
	}, [props.allSelected, props.selectedCount]);
	return (
		<div className="recipient-policy-review-bulk">
			<label className="recipient-policy-review-select-all">
				<input
					aria-label="Select all ready review decisions"
					checked={props.allSelected}
					disabled={props.applying || props.actionableCount === 0}
					onChange={(event) => props.onSelectAll(event.currentTarget.checked)}
					ref={selectAllRef}
					type="checkbox"
				/>
				<span>Select all ready decisions</span>
			</label>
			<div className="recipient-policy-review-bulk-actions">
				<button
					className="settings-button"
					disabled={props.applying || props.applySelectedBlocked || props.selectedCount === 0}
					onClick={props.onApplySelected}
					type="button"
				>
					{props.applying ? "Applying…" : `Apply selected (${props.selectedCount})`}
				</button>
			</div>
		</div>
	);
}

function initialDecisions(groups: ReviewGroup[]): Record<string, RecipientPolicyReviewDecisionV1> {
	return Object.fromEntries(groups.map((group) => [group.key, group.items[0].recommendedDecision]));
}

function bulkResultMessage(groups: ReviewGroup[], result: ApplyResult): string {
	if (result.failed)
		return "Some decisions did not update. Check the refreshed list and try again.";
	if (result.stale) return "Some decisions changed since loaded. Check the refreshed choices.";
	for (const group of groups) {
		for (const item of group.items) staleReviewItems.delete(item.reviewItemId);
	}
	return `Applied ${countLabel(groups.length, "decision")}`;
}

async function applyReviewGroups(
	groups: ReviewGroup[],
	decisions: Record<string, RecipientPolicyReviewDecisionV1>,
): Promise<ApplyResult> {
	const requests = groups.flatMap((group) =>
		requestsForGroup(group, decisions[group.key] ?? group.items[0].recommendedDecision),
	);
	return applyBulkDecisions(requests);
}

function BlockedRow({
	item,
	options,
}: {
	item: RecipientPolicyBlockedItemV1;
	options: RecipientPolicyReviewRenderOptions;
}) {
	const detailsId = `recipient-policy-blocked-details-${useId()}`;
	const helpId = `recipient-policy-repair-help-${useId()}`;
	const [detailsOpen, setDetailsOpen] = useState(false);
	const pending = usePendingEntry(pendingBlockedRepairs, item.blockedItemId);
	const repairAvailable = Boolean(
		options.onRepair && (options.isRepairAvailable?.(item.repair) ?? true),
	);

	async function repair(trigger: HTMLElement): Promise<void> {
		if (!options.onRepair || pendingBlockedRepairs.has(item.blockedItemId)) return;
		setPendingEntry(pendingBlockedRepairs, item.blockedItemId, true);
		try {
			await options.onRepair(item.repair, trigger);
		} finally {
			setPendingEntry(pendingBlockedRepairs, item.blockedItemId, false);
		}
	}

	return (
		<article className="recipient-policy-review-item recipient-policy-blocked-item">
			<div className="recipient-policy-review-summary">
				<div className="recipient-policy-review-name">
					<strong>{item.finding}</strong>
					<Chip variant="badge" tone="badge-offline">
						Blocked
					</Chip>
				</div>
				<div className="small recipient-policy-review-meta">Owner: {item.ownerLabel}</div>
			</div>
			<div aria-hidden="true" />
			<div className="recipient-policy-review-actions">
				{repairAvailable ? (
					<button
						aria-describedby={helpId}
						className="settings-button"
						disabled={pending}
						onClick={(event) => void repair(event.currentTarget)}
						type="button"
					>
						{item.repair.label}
					</button>
				) : null}
				<button
					aria-controls={detailsId}
					aria-expanded={detailsOpen}
					className="settings-button"
					onClick={() => setDetailsOpen((open) => !open)}
					type="button"
				>
					Details
				</button>
			</div>
			<div
				className="settings-note recipient-policy-review-details"
				hidden={!detailsOpen}
				id={detailsId}
			>
				<div>{item.reason}</div>
				<div id={helpId}>{withoutUnavailableAdvice(item.repairAction)}</div>
			</div>
		</article>
	);
}

function useDecisionChoices(groups: ReviewGroup[]) {
	const [decisions, setDecisions] = useState(() => initialDecisions(groups));
	const decisionsRef = useRef(decisions);
	const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
	const decisionFor = (group: ReviewGroup) =>
		decisions[group.key] ?? group.items[0].recommendedDecision;
	const actionableGroups = groups.filter((group) => !isDecisionBlocked(group, decisionFor(group)));
	const selectedGroups = actionableGroups.filter((group) => selectedKeys.has(group.key));

	function setDecision(group: ReviewGroup, decision: RecipientPolicyReviewDecisionV1): void {
		decisionsRef.current = { ...decisionsRef.current, [group.key]: decision };
		setDecisions(decisionsRef.current);
		if (isDecisionBlocked(group, decision)) setGroupSelected(group.key, false);
	}

	function setGroupSelected(key: string, selected: boolean): void {
		setSelectedKeys((current) => {
			const next = new Set(current);
			if (selected) next.add(key);
			else next.delete(key);
			return next;
		});
	}

	function selectAll(selected: boolean): void {
		setSelectedKeys(selected ? new Set(actionableGroups.map((group) => group.key)) : new Set());
	}

	function clearSelected(groupsToClear: ReviewGroup[]): void {
		setSelectedKeys((current) => {
			const next = new Set(current);
			for (const group of groupsToClear) next.delete(group.key);
			return next;
		});
	}

	return {
		actionableGroups,
		allSelected: actionableGroups.length > 0 && selectedGroups.length === actionableGroups.length,
		clearSelected,
		decisionFor,
		decisionsRef,
		selectAll,
		selectedGroups,
		selectedKeys,
		setDecision,
		setGroupSelected,
	};
}

function useBulkDecisionApplication(
	decisionsRef: RefObject<Record<string, RecipientPolicyReviewDecisionV1>>,
	options: RecipientPolicyReviewRenderOptions,
	status: Signal<string>,
	clearSelected: (groups: ReviewGroup[]) => void,
) {
	const [applying, setApplying] = useState(false);
	const applyingRef = useRef(false);

	async function apply(groups: ReviewGroup[]): Promise<void> {
		if (
			applyingRef.current ||
			groups.length === 0 ||
			groups.some((group) => pendingReviewGroups.has(group.key))
		)
			return;
		applyingRef.current = true;
		setApplying(true);
		for (const group of groups) setPendingEntry(pendingReviewGroups, group.key, true);
		status.value = `Applying ${countLabel(groups.length, "decision")}…`;
		try {
			try {
				const result = await applyReviewGroups(groups, decisionsRef.current);
				status.value = bulkResultMessage(groups, result);
				if (!result.failed && !result.stale) clearSelected(groups);
			} catch (error) {
				status.value = errorMessage(error, "Unable to apply decisions. Try again.");
			}
			await refreshAfterApply(options, status);
		} finally {
			for (const group of groups) setPendingEntry(pendingReviewGroups, group.key, false);
			applyingRef.current = false;
			setApplying(false);
		}
	}

	return { apply, applying };
}

/**
 * A local Identity suggestion is optional: it changes nothing until someone records an answer.
 * Those fold into one disclosure in the Projects card. Everything else needs a decision.
 */
function isOptionalReviewItem(item: RecipientPolicyReviewItemV1): boolean {
	return item.conditionCode === "suggest_local_identity";
}

interface OptionalSharingReview {
	groups: ReviewGroup[];
	options: RecipientPolicyReviewRenderOptions;
}

const optionalSharingReview = signal<OptionalSharingReview>({ groups: [], options: {} });
/** Whether the optional suggestions are expanded. It stays open across refreshes while any remain. */
const optionalSharingOpen = signal(false);

function DecisionList({
	groups,
	options,
	status,
}: {
	groups: ReviewGroup[];
	options: RecipientPolicyReviewRenderOptions;
	status: Signal<string>;
}) {
	const choices = useDecisionChoices(groups);
	const pendingGroupKeys = usePendingReviewGroupKeys();
	const bulk = useBulkDecisionApplication(
		choices.decisionsRef,
		options,
		status,
		choices.clearSelected,
	);
	return (
		<>
			<p className="small recipient-policy-review-note">
				Apply saves your answer. It doesn't change who receives memories.
			</p>
			<BulkControls
				actionableCount={choices.actionableGroups.length}
				allSelected={choices.allSelected}
				applySelectedBlocked={choices.selectedGroups.some((group) =>
					pendingGroupKeys.has(group.key),
				)}
				applying={bulk.applying}
				onApplySelected={() => void bulk.apply(choices.selectedGroups)}
				onSelectAll={choices.selectAll}
				selectedCount={choices.selectedGroups.length}
			/>
			<div className="recipient-policy-review-list recipient-policy-review-decisions">
				{groups.map((group) => (
					<DecisionRow
						decision={choices.decisionFor(group)}
						group={group}
						key={group.key}
						onDecisionChange={(decision) => choices.setDecision(group, decision)}
						onSelectedChange={(selected) => choices.setGroupSelected(group.key, selected)}
						options={options}
						selected={choices.selectedKeys.has(group.key)}
						status={status}
					/>
				))}
			</div>
		</>
	);
}

function BlockedRows({
	items,
	options,
}: {
	items: RecipientPolicyBlockedItemV1[];
	options: RecipientPolicyReviewRenderOptions;
}) {
	return (
		<div className="recipient-policy-review-list">
			{items.map((item) => (
				<BlockedRow item={item} key={item.blockedItemId} options={options} />
			))}
		</div>
	);
}

export function SharingDecisions({
	blockedItems,
	groups,
	options,
}: {
	blockedItems: RecipientPolicyBlockedItemV1[];
	groups: ReviewGroup[];
	options: RecipientPolicyReviewRenderOptions;
}) {
	const status = surfaceStatus.decisions;
	return (
		<section className="card recipient-policy-review" aria-labelledby="recipientPolicyReviewTitle">
			<div className="recipient-policy-review-header">
				<h2 id="recipientPolicyReviewTitle">
					Sharing review <span className="recipient-policy-review-count">{groups.length}</span>
				</h2>
			</div>
			<div className="section-meta recipient-policy-review-status" role="status" aria-live="polite">
				{status.value}
			</div>
			{groups.length > 0 ? (
				<DecisionList groups={groups} options={options} status={status} />
			) : null}
			{blockedItems.length > 0 ? (
				<section className="recipient-policy-review-section recipient-policy-review-blocked">
					<ProjectReviewList
						count={blockedItems.length}
						heading={
							<>
								Blocked repairs{" "}
								<span className="recipient-policy-review-count">{blockedItems.length}</span>
							</>
						}
					>
						<BlockedRows items={blockedItems} options={options} />
					</ProjectReviewList>
				</section>
			) : null}
		</section>
	);
}

function optionalSummaryLabel(count: number): string {
	return count === 1
		? "1 optional sharing suggestion"
		: `${count.toLocaleString()} optional sharing suggestions`;
}

/**
 * Moves focus to the summary when the control that had it leaves the list, as when a saved
 * suggestion's row disappears on refresh. Focus that moved elsewhere on purpose stays there.
 */
function useFocusReturnToSummary(summaryRef: RefObject<HTMLElement>) {
	const lastFocused = useRef<HTMLElement | null>(null);
	useLayoutEffect(() => {
		const previous = lastFocused.current;
		if (!previous || previous.isConnected) return;
		lastFocused.current = null;
		const active = document.activeElement;
		if (active && active !== document.body) return;
		summaryRef.current?.focus();
	});
	return (event: FocusEvent) => {
		lastFocused.current = event.target instanceof HTMLElement ? event.target : null;
	};
}

/** The optional sharing suggestions, collapsed into one line above the Projects table. */
export function OptionalSharingSuggestions() {
	const { groups, options } = optionalSharingReview.value;
	const status = surfaceStatus.optional;
	const summaryRef = useRef<HTMLElement>(null);
	const onFocusIn = useFocusReturnToSummary(summaryRef);
	useEffect(() => {
		if (groups.length === 0) optionalSharingOpen.value = false;
	}, [groups.length]);
	return (
		<div className="recipient-policy-optional">
			<div className="sr-only" role="status" aria-live="polite">
				{status.value}
			</div>
			{groups.length > 0 ? (
				<details
					className="recipient-policy-optional-details"
					onFocusIn={onFocusIn}
					onToggle={(event) => {
						optionalSharingOpen.value = event.currentTarget.open;
					}}
					open={optionalSharingOpen.value}
				>
					<summary ref={summaryRef}>{optionalSummaryLabel(groups.length)}</summary>
					<div className="recipient-policy-optional-body">
						{/* A visible copy of the live region above, which screen readers already hear. */}
						{status.value ? (
							<p aria-hidden="true" className="section-meta recipient-policy-review-status">
								{status.value}
							</p>
						) : null}
						<DecisionList groups={groups} options={options} status={status} />
					</div>
				</details>
			) : null}
		</div>
	);
}

export function renderRecipientPolicyReview(
	mount: HTMLElement,
	review: RecipientPolicyReviewListV1,
	options: RecipientPolicyReviewRenderOptions = {},
): void {
	optionalSharingReview.value = {
		groups: groupReviewItems(review.reviewItems.filter(isOptionalReviewItem)),
		options,
	};
	const groups = groupReviewItems(review.reviewItems.filter((item) => !isOptionalReviewItem(item)));
	if (groups.length === 0 && review.blockedItems.length === 0) {
		render(null, mount);
		mount.hidden = true;
		return;
	}
	mount.hidden = false;
	render(
		<SharingDecisions blockedItems={review.blockedItems} groups={groups} options={options} />,
		mount,
	);
}

export function renderRecipientPolicyReviewLoadError(mount: HTMLElement, error: unknown): void {
	optionalSharingReview.value = { groups: [], options: {} };
	mount.hidden = false;
	render(
		<section className="card recipient-policy-review">
			<h2>Sharing review</h2>
			<p className="settings-note project-attention-note" role="status">
				{errorMessage(error, "Unable to load sharing decisions. Try again.")}
			</p>
		</section>,
		mount,
	);
}
