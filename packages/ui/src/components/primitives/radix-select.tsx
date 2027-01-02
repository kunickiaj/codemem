import * as Select from "@radix-ui/react-select";
import { useId } from "preact/hooks";

const VALUE_PREFIX = "__codemem-select-value__:";

/* Inline SVGs for the select trigger chevron and item indicator. Using
 * inline SVG (not <i data-lucide=...>) sidesteps a race condition: Radix
 * Select mounts its content in a Portal on open, after the Settings
 * dialog's only createIcons() pass has already run, so a lucide stub
 * inside the portal would never get replaced. */
function SelectChevronIcon() {
	return (
		<svg
			aria-hidden="true"
			fill="none"
			height="14"
			stroke="currentColor"
			stroke-linecap="round"
			stroke-linejoin="round"
			stroke-width="2"
			viewBox="0 0 24 24"
			width="14"
		>
			<title>Open</title>
			<path d="m6 9 6 6 6-6" />
		</svg>
	);
}

function SelectCheckIcon() {
	return (
		<svg
			aria-hidden="true"
			fill="none"
			height="14"
			stroke="currentColor"
			stroke-linecap="round"
			stroke-linejoin="round"
			stroke-width="2"
			viewBox="0 0 24 24"
			width="14"
		>
			<title>Selected</title>
			<path d="M20 6 9 17l-5-5" />
		</svg>
	);
}

function encodeValue(value: string): string {
	return `${VALUE_PREFIX}${value}`;
}

function decodeValue(value: string): string {
	return value.startsWith(VALUE_PREFIX) ? value.slice(VALUE_PREFIX.length) : value;
}

export type RadixSelectOption = {
	value: string;
	label: string;
	disabled?: boolean;
	/** What choosing it does, shown under the label in the open list only. */
	description?: string;
};

type RadixSelectProps = {
	ariaLabel?: string;
	className?: string;
	contentClassName?: string;
	disabled?: boolean;
	id?: string;
	onValueChange: (value: string) => void;
	options: RadixSelectOption[];
	placeholder?: string;
	size?: "default" | "compact";
	triggerClassName?: string;
	value: string;
};

function RadixSelectItem({ option }: { option: RadixSelectOption }) {
	const descriptionId = useId();
	return (
		<Select.Item
			aria-describedby={option.description ? descriptionId : undefined}
			className="radix-select-item"
			disabled={option.disabled}
			title={option.label}
			value={encodeValue(option.value)}
		>
			<Select.ItemText>{option.label}</Select.ItemText>
			{option.description ? (
				<span className="radix-select-description" id={descriptionId}>
					{option.description}
				</span>
			) : null}
			<Select.ItemIndicator className="radix-select-indicator">
				<SelectCheckIcon />
			</Select.ItemIndicator>
		</Select.Item>
	);
}

export function RadixSelect({
	ariaLabel,
	className,
	contentClassName,
	disabled = false,
	id,
	onValueChange,
	options,
	placeholder,
	size = "default",
	triggerClassName,
	value,
}: RadixSelectProps) {
	// Keep empty values controlled so clearing a filter cannot retain the previous selection.
	const showPlaceholder = value === "" && !options.some((option) => option.value === "");
	const encodedValue = showPlaceholder ? "" : encodeValue(value);

	return (
		<Select.Root
			disabled={disabled}
			onValueChange={(nextValue) => onValueChange(decodeValue(nextValue))}
			value={encodedValue}
		>
			<Select.Trigger
				aria-label={ariaLabel}
				className={["radix-select-trigger", triggerClassName ?? className]
					.filter(Boolean)
					.join(" ")}
				data-size={size}
				data-value={value}
				id={id}
				type="button"
			>
				<Select.Value placeholder={placeholder} />
				<Select.Icon className="radix-select-icon" aria-hidden="true">
					<SelectChevronIcon />
				</Select.Icon>
			</Select.Trigger>
			<Select.Portal>
				<Select.Content
					className={["radix-select-content", contentClassName].filter(Boolean).join(" ")}
					position="popper"
					sideOffset={4}
				>
					<Select.Viewport className="radix-select-viewport">
						{options.map((option) => (
							<RadixSelectItem key={encodeValue(option.value)} option={option} />
						))}
					</Select.Viewport>
				</Select.Content>
			</Select.Portal>
		</Select.Root>
	);
}
