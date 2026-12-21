import { useEffect, useState } from "preact/hooks";

export function LearningPlaceholder({ rows = 1 }: { rows?: number }) {
	return (
		<div className="learning-placeholder" aria-hidden="true">
			{Array.from({ length: rows }, (_, index) => (
				<div className="learning-placeholder-row" key={index}>
					<div className="project-inventory-skeleton-line title" />
					<div className="project-inventory-skeleton-line signal" />
					<div className="project-inventory-skeleton-line meta" />
				</div>
			))}
		</div>
	);
}

export function LoadingStatus({ message }: { message: string }) {
	const [visible, setVisible] = useState(false);
	useEffect(() => {
		const timer = window.setTimeout(() => setVisible(true), 150);
		return () => window.clearTimeout(timer);
	}, []);
	return (
		<span className="sr-only" role="status">
			{visible && message}
		</span>
	);
}
