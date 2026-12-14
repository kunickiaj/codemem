import { useId } from "preact/hooks";

type ProjectLabel = { id: string; label: string };
type SpaceProject = ProjectLabel & { memoryCount: number | null };
type Space = {
	id: string;
	label: string;
	placementEvidence?: "complete" | "incomplete";
	projects: readonly SpaceProject[];
};

export type SpacesPanelData = {
	spaces: readonly Space[];
	localProjects: readonly SpaceProject[];
	reviewProjects: readonly ProjectLabel[];
};

export type SpacesPanelState =
	| { status: "loading" }
	| { status: "ready"; data: SpacesPanelData }
	| { status: "unavailable" };

type SpacesPanelProps = { state: SpacesPanelState; onRetry: () => void };

const listStyle = { paddingInlineStart: "var(--sp-5)", marginBlockStart: "var(--sp-1)" };
const groupStyle = { marginBlockStart: "var(--sp-3)" };

function countLabel(count: number, singular: string, plural: string): string {
	return `${count.toLocaleString()} ${count === 1 ? singular : plural}`;
}

function ProjectList({ projects }: { projects: readonly SpaceProject[] }) {
	if (!projects.length) return <p className="section-meta">No projects</p>;

	return (
		<ul style={listStyle}>
			{projects.map(({ id, label, memoryCount }) => (
				<li key={id}>
					{label}
					{memoryCount !== null && (
						<span style={{ color: "var(--text-secondary)", fontSize: "var(--font-size-sm)" }}>
							{" · "}
							{countLabel(memoryCount, "memory", "memories")}
						</span>
					)}
				</li>
			))}
		</ul>
	);
}

function SpaceDisclosure({ space }: { space: Space }) {
	const incomplete = space.placementEvidence === "incomplete";
	return (
		<details
			className="settings-config-details"
			style={{
				marginBlockStart: "var(--sp-1)",
				fontSize: "inherit",
				borderBlockEnd: "1px solid var(--border)",
			}}
		>
			<summary style={{ paddingBlock: "var(--sp-1)", minHeight: "24px" }}>
				<strong style={{ color: "var(--text-primary)" }}>{space.label}</strong>
				{!incomplete && (
					<span className="mono" style={{ marginInlineStart: "var(--sp-2)" }}>
						{" "}
						{countLabel(space.projects.length, "project", "projects")}
					</span>
				)}
			</summary>
			<div style={{ paddingBlockEnd: "var(--sp-2)" }}>
				{incomplete && <p className="section-meta">Project counts are unavailable.</p>}
				{(!incomplete || space.projects.length > 0) && <ProjectList projects={space.projects} />}
			</div>
		</details>
	);
}

function ReviewGroup({ projects }: { projects: readonly ProjectLabel[] }) {
	if (!projects.length) return null;

	return (
		<div style={groupStyle}>
			<h3>Review</h3>
			<p style={{ color: "var(--text-secondary)", fontSize: "var(--font-size-sm)" }}>
				Conflicting Space assignments
			</p>
			<ul style={listStyle}>
				{projects.map(({ id, label }) => (
					<li key={id}>{label}</li>
				))}
			</ul>
		</div>
	);
}

function LocalProjectsGroup({ projects }: { projects: readonly SpaceProject[] }) {
	if (!projects.length) return null;

	return (
		<div style={groupStyle}>
			<h3>This device only</h3>
			<ProjectList projects={projects} />
		</div>
	);
}

function SpacesContent({ state, onRetry }: SpacesPanelProps) {
	if (state.status === "loading") return <p role="status">Loading Spaces…</p>;

	if (state.status === "unavailable") {
		return (
			<div>
				<p className="section-meta" role="status">
					Could not load Spaces.
				</p>
				<button className="settings-button" onClick={() => onRetry()} type="button">
					Retry
				</button>
			</div>
		);
	}

	const { spaces, localProjects, reviewProjects } = state.data;
	return (
		<div style={{ overflowWrap: "anywhere" }}>
			{spaces.length === 0 && <p className="section-meta">No Spaces yet</p>}
			{spaces.map((space) => (
				<SpaceDisclosure key={space.id} space={space} />
			))}
			<LocalProjectsGroup projects={localProjects} />
			<ReviewGroup projects={reviewProjects} />
		</div>
	);
}

export function SpacesPanel(props: SpacesPanelProps) {
	const headingId = useId();
	return (
		<section className="card spaces-panel" aria-labelledby={headingId}>
			<h2 id={headingId}>Spaces</h2>
			<SpacesContent {...props} />
		</section>
	);
}
