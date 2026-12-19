import { useId, useState } from "preact/hooks";
import { Chip } from "./primitives/chip";

type ProjectLabel = { id: string; label: string };
type SpaceProject = ProjectLabel & { memoryCount: number };
type SpaceDevice = { id: string; name: string; thisDevice: boolean };
type Space = {
	id: string;
	label: string;
	devices: readonly SpaceDevice[];
	projects: readonly SpaceProject[];
};

export type SpacesPanelData = {
	spaces: readonly Space[];
	/** The name of the device-local Space, which depends on whether a coordinator is configured. */
	localLabel: string;
	localProjects: readonly SpaceProject[];
	reviewProjects: readonly ProjectLabel[];
};

export type SpacesPanelState =
	| { status: "loading" }
	| { status: "ready"; data: SpacesPanelData }
	| { status: "unavailable" };

type SpacesPanelProps = { state: SpacesPanelState; onRetry: () => void };

const CHIP_LIMIT = 8;

function countLabel(count: number, singular: string, plural: string): string {
	return `${count.toLocaleString()} ${count === 1 ? singular : plural}`;
}

function LimitedChips<T>({
	items,
	render,
}: {
	items: readonly T[];
	render: (item: T) => preact.JSX.Element;
}) {
	const [expanded, setExpanded] = useState(false);
	if (items.length === 0) return <span className="small">None</span>;
	const visible = expanded ? items : items.slice(0, CHIP_LIMIT);
	const hidden = items.length - CHIP_LIMIT;
	return (
		<div className="recipient-policy-sharing-chips">
			{visible.map(render)}
			{hidden > 0 && (
				<button
					aria-expanded={expanded}
					className="recipient-policy-sharing-more"
					onClick={() => setExpanded((current) => !current)}
					type="button"
				>
					{expanded ? "Show fewer" : `+${hidden} more`}
				</button>
			)}
		</div>
	);
}

function ProjectChips({ projects }: { projects: readonly SpaceProject[] }) {
	return (
		<LimitedChips
			items={projects}
			render={({ id, label, memoryCount }) => (
				<Chip
					key={id}
					title={`${label}: ${countLabel(memoryCount, "memory", "memories")}`}
					variant="tag"
				>
					{label} · {memoryCount.toLocaleString()}
				</Chip>
			)}
		/>
	);
}

function SpaceCard({ space }: { space: Space }) {
	const titleId = useId();
	return (
		<article
			aria-labelledby={titleId}
			className="peer-card peer-card--padded recipient-policy-sharing-card"
		>
			<div className="peer-title recipient-policy-sharing-card-title">
				<h3 id={titleId}>{space.label}</h3>
			</div>
			<div className="recipient-policy-sharing-identity-rows">
				<div>
					<strong>Devices · {space.devices.length}</strong>
					<LimitedChips
						items={space.devices}
						render={(device) => (
							<Chip key={device.id} tone="device" variant="provenance">
								{device.name}
							</Chip>
						)}
					/>
				</div>
				<div>
					<strong>Projects · {space.projects.length}</strong>
					<ProjectChips projects={space.projects} />
				</div>
			</div>
		</article>
	);
}

function LocalProjectsCard({
	label,
	projects,
}: {
	label: string;
	projects: readonly SpaceProject[];
}) {
	const titleId = useId();
	if (!projects.length) return null;
	return (
		<article
			aria-labelledby={titleId}
			className="peer-card peer-card--padded recipient-policy-sharing-card"
		>
			<div className="peer-title recipient-policy-sharing-card-title">
				<h3 id={titleId}>{label}</h3>
			</div>
			<div className="recipient-policy-sharing-identity-rows">
				<div>
					<strong>Projects · {projects.length}</strong>
					<ProjectChips projects={projects} />
				</div>
			</div>
		</article>
	);
}

function SplitProjectsNotice({ projects }: { projects: readonly ProjectLabel[] }) {
	if (!projects.length) return null;
	return (
		<div className="peer-card peer-card--padded recipient-policy-sharing-attention" role="note">
			<strong>Projects in more than one Space</strong>
			<p className="small">
				Each Space's devices receive that Space's memories of these Projects. To keep a Project in
				one Space, choose its Space in Projects on each device that wrote memories for it.
			</p>
			<LimitedChips
				items={projects}
				render={({ id, label }) => (
					<Chip key={id} variant="tag">
						{label}
					</Chip>
				)}
			/>
		</div>
	);
}

function SpacesContent({ state, onRetry }: SpacesPanelProps) {
	if (state.status === "loading") {
		return (
			<p className="small" role="status">
				Loading Spaces…
			</p>
		);
	}
	if (state.status === "unavailable") {
		return (
			<div>
				<p className="small" role="status">
					Could not load Spaces.
				</p>
				<button className="settings-button" onClick={() => onRetry()} type="button">
					Retry
				</button>
			</div>
		);
	}
	const { spaces, localLabel, localProjects, reviewProjects } = state.data;
	return (
		<>
			<SplitProjectsNotice projects={reviewProjects} />
			{spaces.length === 0 && <p className="small">This device is not in any Space yet.</p>}
			<div className="recipient-policy-sharing-grid recipient-policy-sharing-responsive-grid">
				{spaces.map((space) => (
					<SpaceCard key={space.id} space={space} />
				))}
				<LocalProjectsCard label={localLabel} projects={localProjects} />
			</div>
		</>
	);
}

export function SpacesPanel(props: SpacesPanelProps) {
	const headingId = useId();
	return (
		<section aria-labelledby={headingId} className="spaces-panel">
			<div className="recipient-policy-sharing-header">
				<h2 id={headingId}>Spaces</h2>
				<p className="small">Each Space's devices receive the shared memories of its Projects.</p>
			</div>
			<SpacesContent {...props} />
		</section>
	);
}
