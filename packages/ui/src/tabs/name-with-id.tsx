import type { DeviceLabel } from "../lib/api/space-access";
import { shownName } from "../lib/project-names";

/* A name can hold anything. The ID is an element of its own, which a name can't imitate or move. */

export const Name = ({ name }: Pick<DeviceLabel, "name">) => <bdi>{shownName(name)}</bdi>;

export const NameWithId = ({ name, shortId }: DeviceLabel) => (
	<>
		<Name name={name} /> (<code>{shortId}</code>)
	</>
);

/** For a control's accessible name, which holds text only. */
export const nameWithId = ({ name, shortId }: DeviceLabel) => `${shownName(name)} (${shortId})`;
