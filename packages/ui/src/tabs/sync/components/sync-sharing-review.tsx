import { useState } from "preact/hooks";

export interface SyncSharingReviewItem {
	actorDisplayName: string;
	actorId: string;
	peerName: string;
	privateCount: number;
	scopeLabel: string;
	shareableCount: number;
}

export interface SyncLegacySharedReviewItem {
	groups?: SyncLegacySharedReviewGroup[];
	memoryCount: number;
	scopeId: string;
	totalGroupCount?: number;
}

export interface SyncLegacySharedReviewGroup {
	displayProject: string;
	identitySource: string;
	lastUpdatedAt: string | null;
	memoryCount: number;
	memorySamples?: SyncLegacySharedReviewMemorySample[];
	workspaceIdentity: string;
}

export interface SyncLegacySharedReviewMemorySample {
	bodyPreview: string | null;
	createdAt: string | null;
	cwd: string | null;
	gitRemote: string | null;
	id: number;
	kind: string | null;
	ownership: "local" | "peer" | null;
	project: string | null;
	title: string;
	updatedAt: string | null;
}

type SyncSharingReviewProps = {
	items: SyncSharingReviewItem[];
	legacyReview?: SyncLegacySharedReviewItem | null;
	onLegacyReview?: () => void;
	onReview: () => void;
};

function formatIdentitySource(source: string): string {
	switch (source) {
		case "cwd":
			return "Matched by folder";
		case "git_remote":
			return "Matched by git remote";
		case "workspace_id":
			return "Matched by workspace";
		case "project":
			return "Matched by project name";
		case "unmapped":
			return "Missing project identity";
		default:
			return `Matched by ${source.replace(/_/g, " ")}`;
	}
}

function needsProjectCleanup(group: SyncLegacySharedReviewGroup): boolean {
	const label = group.displayProject.toLowerCase();
	return (
		label.includes("fatal:") ||
		label.includes("not a git repository") ||
		label === "unknown project" ||
		group.identitySource === "unmapped"
	);
}

function displayProjectTitle(group: SyncLegacySharedReviewGroup): string {
	return needsProjectCleanup(group) ? "Unclear project identity" : group.displayProject;
}

function formatSampleDate(value: string | null): string {
	if (!value) return "date unavailable";
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return value;
	return new Intl.DateTimeFormat("en-US", {
		day: "numeric",
		month: "short",
		timeZone: "UTC",
		year: "numeric",
	}).format(date);
}

function sampleOrigin(sample: SyncLegacySharedReviewMemorySample): string {
	if (sample.gitRemote) return sample.gitRemote;
	if (sample.cwd) return sample.cwd;
	if (sample.project) return sample.project;
	return "source identity unavailable";
}

function LegacyMemorySamples({ group }: { group: SyncLegacySharedReviewGroup }) {
	const samples = group.memorySamples ?? [];
	if (!samples.length) {
		return <div className="legacy-review-cleanup-note">No samples available.</div>;
	}
	return (
		<details className="legacy-review-samples">
			<summary>
				Inspect {samples.length} {samples.length === 1 ? "sample" : "samples"}
			</summary>
			<ul className="legacy-review-sample-list">
				{samples.map((sample) => (
					<li className="legacy-review-sample" key={sample.id}>
						<div className="legacy-review-sample-title">{sample.title}</div>
						<div className="legacy-review-group-meta">
							{sample.kind || "memory"} · {formatSampleDate(sample.updatedAt ?? sample.createdAt)}
							{sample.ownership === "local" ? " · Marked as yours" : null}
							{sample.ownership === "peer" ? " · From another device" : null}
						</div>
						{sample.bodyPreview ? (
							<div className="legacy-review-sample-body">{sample.bodyPreview}</div>
						) : null}
						<div className="legacy-review-group-meta mono">{sampleOrigin(sample)}</div>
					</li>
				))}
			</ul>
		</details>
	);
}

function SharingReviewRow({
	item,
	onReview,
}: {
	item: SyncSharingReviewItem;
	onReview: () => void;
}) {
	return (
		<div className="actor-row">
			<div className="actor-details">
				<div className="actor-title">
					<strong>{item.peerName}</strong>
					<span className="badge actor-badge">person: {item.actorDisplayName || item.actorId}</span>
				</div>
				<div className="peer-meta">
					{item.shareableCount} share by default · {item.privateCount} marked Only me ·{" "}
					{item.scopeLabel}
				</div>
			</div>
			<div className="actor-actions">
				<button type="button" className="settings-button" onClick={onReview}>
					Review my memories in Feed
				</button>
			</div>
		</div>
	);
}

function memoryCountLabel(count: number): string {
	return `${count.toLocaleString()} ${count === 1 ? "memory" : "memories"}`;
}

export function olderMemorySummary(memoryCount: number, groupCount: number): string {
	return `${memoryCountLabel(memoryCount)} in ${groupCount.toLocaleString()} ${groupCount === 1 ? "project" : "projects"}`;
}

function LegacyProject({ group }: { group: SyncLegacySharedReviewGroup }) {
	return (
		<li className="legacy-review-group">
			<div className="legacy-review-group-main">
				<div className="legacy-review-title-wrap">
					<div>
						<div className="legacy-review-group-title">{displayProjectTitle(group)}</div>
						<div className="legacy-review-group-meta">
							{formatIdentitySource(group.identitySource)}
						</div>
					</div>
				</div>
				<span className="legacy-review-count">{memoryCountLabel(group.memoryCount)}</span>
			</div>
			<LegacyMemorySamples group={group} />
		</li>
	);
}

function LegacyProjects({ groups }: { groups: SyncLegacySharedReviewGroup[] }) {
	const [query, setQuery] = useState("");
	const search = query.trim().toLowerCase();
	const visible = groups.filter((group) =>
		[
			displayProjectTitle(group),
			group.workspaceIdentity,
			formatIdentitySource(group.identitySource),
		].some((value) => value.toLowerCase().includes(search)),
	);
	return (
		<>
			<div className="legacy-review-toolbar">
				<input
					aria-label="Search listed projects"
					className="peer-scope-input legacy-review-search"
					onInput={(event) => setQuery(event.currentTarget.value)}
					placeholder="Search listed projects"
					type="search"
					value={query}
				/>
			</div>
			{visible.length === 0 ? <p role="status">No listed projects match your search.</p> : null}
			<ul className="legacy-review-groups" aria-label="Projects with older shared memories">
				{visible.map((group) => (
					<LegacyProject group={group} key={group.workspaceIdentity} />
				))}
			</ul>
		</>
	);
}

function LegacySharedReviewRow({
	item,
	onReview,
}: {
	item: SyncLegacySharedReviewItem;
	onReview?: () => void;
}) {
	const groups = item.groups ?? [];
	const total = item.totalGroupCount ?? groups.length;
	return (
		<div className="legacy-review-card">
			<div className="legacy-review-header">
				<div>
					<div className="actor-title">
						<strong>Older shared memories</strong>
						<span className="badge badge-offline">Read-only</span>
					</div>
					<div className="peer-meta legacy-review-summary">
						{olderMemorySummary(item.memoryCount, total)}
						{groups.length < total
							? ` · Showing ${groups.length.toLocaleString()} of ${total.toLocaleString()} projects`
							: ""}
					</div>
					<div className="peer-meta legacy-review-warning">
						You can’t move these memories to a Space in this version. Reviewing them doesn’t change
						sharing or remove copies from other devices.
					</div>
				</div>
				{onReview ? (
					<div className="actor-actions">
						<button type="button" className="settings-button" onClick={onReview}>
							Manage all projects
						</button>
					</div>
				) : null}
			</div>
			{groups.length ? <LegacyProjects groups={groups} /> : null}
		</div>
	);
}

export function SyncSharingReview({
	items,
	legacyReview,
	onLegacyReview,
	onReview,
}: SyncSharingReviewProps) {
	return (
		<>
			{legacyReview ? (
				<LegacySharedReviewRow item={legacyReview} onReview={onLegacyReview} />
			) : null}
			{items.map((item) => (
				<SharingReviewRow
					key={`${item.peerName}:${item.actorId}:${item.scopeLabel}`}
					item={item}
					onReview={onReview}
				/>
			))}
		</>
	);
}
