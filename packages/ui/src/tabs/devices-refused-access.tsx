import { useEffect, useState } from "preact/hooks";
import { loadRefusedAccess, type RefusedAccessReport } from "../lib/api/refused-access";

/** Access that devices still have in an adopted group after a removal or exclusion. */
export function RefusedAccess({
	load = loadRefusedAccess,
	revision,
}: {
	load?: typeof loadRefusedAccess;
	revision: number;
}) {
	const [report, setReport] = useState<RefusedAccessReport | null>(null);
	useEffect(() => {
		const controller = new AbortController();
		// A read that fails keeps what was shown. The rest of Devices says when the Viewer is gone.
		load(controller.signal).then(
			(next) => controller.signal.aborted || setReport(next),
			() => {},
		);
		return () => controller.abort();
	}, [load, revision]);
	if (!report?.summary) return null;
	return (
		<aside
			aria-labelledby="devices-refused-access-heading"
			className="peer-card peer-card--padded recipient-policy-sharing-attention"
		>
			<h3 id="devices-refused-access-heading">Access after a removal or exclusion</h3>
			<p>
				{report.summary} Run <code>codemem sync doctor</code> to check now.
			</p>
			<ul>
				{(report.items ?? []).map((item) => (
					<li key={`${item.device} ${item.space} ${item.command}`}>
						{item.device} still has access to "{item.space}" {item.why}.{" "}
						{item.through ? `${item.through} ` : null}
						{item.command ? (
							<>
								To end the access, run <code>{item.command}</code>
							</>
						) : (
							item.instead
						)}
					</li>
				))}
			</ul>
		</aside>
	);
}
