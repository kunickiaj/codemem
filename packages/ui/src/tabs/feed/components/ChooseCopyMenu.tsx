import { useRef } from "preact/hooks";
import { ActionMenu, type MenuAction } from "../../../components/primitives/action-menu";

/** Opens the choice between the copies of a card's memory. Focus returns to the menu's trigger. */
export type ChooseCopy = (trigger: HTMLElement | null) => void;

/** Empty for a memory without another copy to choose. */
export const chooseCopyActions = (
	chooseCopy: ChooseCopy | undefined,
	trigger: { current: HTMLElement | null },
): MenuAction[] =>
	chooseCopy ? [{ label: "Choose a copy…", onSelect: () => chooseCopy(trigger.current) }] : [];

/** For a card that has no other action. */
export function ChooseCopyMenu({ chooseCopy, title }: { chooseCopy: ChooseCopy; title: string }) {
	const trigger = useRef<HTMLButtonElement | null>(null);
	return (
		<ActionMenu
			actions={chooseCopyActions(chooseCopy, trigger)}
			label={`Actions for ${title}`}
			triggerRef={(element) => {
				trigger.current = element;
			}}
		/>
	);
}
