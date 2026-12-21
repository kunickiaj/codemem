import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";

/** Keep short reviews inline without pushing the inventory below long repair lists. */
export function ProjectReviewList({
	count,
	heading,
	headingId,
	children,
}: {
	count: number;
	heading: ComponentChildren;
	headingId?: string;
	children: ComponentChildren;
}) {
	const [expanded, setExpanded] = useState(false);
	const compact = count > 3;
	return (
		<>
			<h3 id={headingId}>
				{compact ? (
					<button
						type="button"
						className="settings-button project-review-toggle"
						aria-expanded={expanded}
						onClick={() => setExpanded((open) => !open)}
					>
						{heading}
					</button>
				) : (
					heading
				)}
			</h3>
			{!compact || expanded ? children : null}
		</>
	);
}
