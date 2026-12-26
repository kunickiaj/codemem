import { SyncHealthState, SyncHealthSummary } from "../../../components/sync-health";
import { state } from "../../../lib/state";
import type { UiTeamSyncPrimaryStatus } from "../view-model";

export function AdvancedSyncStatus({ status }: { status: UiTeamSyncPrimaryStatus }) {
	const disabled = status.state === "disabled";
	if (!disabled && status.state !== "needs-attention")
		return (
			<SyncHealthSummary
				health={state.lastSyncStatus?.sync_health}
				incomplete={state.lastSyncStatus?.unapplied_incomplete}
			/>
		);
	return (
		<div className="advanced-sync-status-label" role="status">
			<strong className="xl">
				<SyncHealthState
					label={disabled ? "Sync is off" : "Sync needs attention"}
					state={disabled ? "disabled" : "needs_attention"}
				/>
			</strong>
		</div>
	);
}
