import { useRef } from "preact/hooks";
import { ActionMenu, type MenuAction } from "../../components/primitives/action-menu";

interface ProjectRowMenuProps {
	label: string;
	canChangeProject: boolean;
	canForget: boolean;
	onExplainProjectChange: (trigger: HTMLElement) => void;
	/** Null when the Space column settles the Project's Space. */
	onExplainSpaceChange: ((trigger: HTMLElement) => void) | null;
	onForget: () => void;
}

export function ProjectRowMenu(props: ProjectRowMenuProps) {
	const trigger = useRef<HTMLButtonElement>(null);
	const { onExplainSpaceChange } = props;
	const actions: MenuAction[] = [
		...(onExplainSpaceChange
			? [
					{
						label: "Space change unavailable…",
						onSelect: () => trigger.current && onExplainSpaceChange(trigger.current),
					},
				]
			: []),
		{
			disabled: !props.canChangeProject,
			label: "Project change unavailable…",
			onSelect: () => trigger.current && props.onExplainProjectChange(trigger.current),
		},
		{
			danger: true,
			disabled: !props.canForget,
			label: "Forget local memories…",
			onSelect: props.onForget,
		},
	];
	return (
		<div className="project-row-menu">
			<ActionMenu
				actions={actions}
				label={`More actions for ${props.label}`}
				triggerRef={(element) => {
					trigger.current = element;
				}}
			/>
		</div>
	);
}

export function ProjectClusterMenu({
	label,
	onExplainSpaceChange,
}: {
	label: string;
	onExplainSpaceChange: (trigger: HTMLElement) => void;
}) {
	const trigger = useRef<HTMLButtonElement>(null);
	return (
		<div className="project-row-menu">
			<ActionMenu
				actions={[
					{
						label: "Space change unavailable…",
						onSelect: () => trigger.current && onExplainSpaceChange(trigger.current),
					},
				]}
				label={`More actions for ${label}`}
				triggerRef={(element) => {
					trigger.current = element;
				}}
			/>
		</div>
	);
}
