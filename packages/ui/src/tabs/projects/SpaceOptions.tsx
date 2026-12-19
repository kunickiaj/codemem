import type { ProjectsInventoryViewModel } from "../projects-inventory-model";
import { scopeOptionLabel } from "./project-view";

type SpaceGroup = ProjectsInventoryViewModel["scopeGroups"][number];

function GroupOptions({ group }: { group: SpaceGroup }) {
	return (
		<>
			{group.scopes.map((scope) => (
				<option key={scope.scope_id} value={scope.scope_id}>
					{scopeOptionLabel(scope, group.scopes)}
				</option>
			))}
		</>
	);
}

/** A Space picker's options. A group without a label lists its Spaces under their own names. */
export function SpaceOptions({ groups }: { groups: readonly SpaceGroup[] }) {
	return (
		<>
			{groups.map((group) => {
				if (group.label === null) return <GroupOptions group={group} key={group.key} />;
				return (
					<optgroup key={group.key} label={group.label}>
						<GroupOptions group={group} />
					</optgroup>
				);
			})}
		</>
	);
}
