/* Settings modal lifecycle — mounts the Preact dialog shell, wires
 * the public open/close/save/init API, and binds the SettingsDialogShell
 * to SettingsDialogContent + the settingsState-driven handlers. */

import { render } from "preact";
import { openDiagnosticsDrawer } from "../../components/diagnostics";
import * as api from "../../lib/api";
import { $, $button } from "../../lib/dom";
import { showGlobalNotice } from "../../lib/notice";
import { state } from "../../lib/state";
import { saveConfigWithJoinConfirmation } from "../coordinator-join-confirmation";
import {
	completeFirstRunStep,
	focusFirstRunGuide,
	reopenFirstRunGuide,
} from "../feed/data/first-run-guide";
import { ObserverApplyDetails } from "./components/ObserverApplyDetails";
import type { ObserverStatusShape } from "./components/ObserverStatusBanner";
import { ObserverStatusBanner as ObserverStatusBannerComponent } from "./components/ObserverStatusBanner";
import { SettingsDialogShell } from "./components/SettingsDialogShell";
import { SettingsModalContent } from "./components/SettingsModalContent";
import {
	canEditAutomaticAuth,
	effectiveObserverRuntime,
	hasExplicitObserverRuntime,
} from "./components/SettingsOutcome";
import {
	collectSettingsPayload,
	isProtectedConfigKey,
	renderObserverStatusBanner,
} from "./data/config-loader";
import { diffSettingsPayload } from "./data/diff-payload";
import { createSettingsEventHandlers } from "./data/event-handlers";
import {
	getObserverModelDescription as getObserverModelDescriptionRaw,
	getObserverModelHint as getObserverModelHintRaw,
	getObserverModelLabel as getObserverModelLabelRaw,
	getObserverModelTooltip as getObserverModelTooltipRaw,
	hiddenUnlessAdvanced as hiddenUnlessAdvancedRaw,
	protectedConfigHelp,
} from "./data/model-accessors";
import { buildSettingsNotice } from "./data/notice";
import { reconcileObserverRouting, updateObserverApply } from "./data/observer-apply";
import { pendingRestartRequired } from "./data/restart-preview";
import { settingsState, settingsView } from "./data/state";
import {
	getSettingsViewState,
	hideHelpTooltip,
	onAdvancedToggle,
	setDirty,
	setSettingsOpen,
	setSettingsTab,
	updateFormState,
	updateRenderState,
} from "./data/state-ops";
import type { SettingsPanelProps } from "./data/types";

const getObserverModelHint = (): string =>
	getObserverModelHintRaw(
		{
			...getSettingsViewState().renderState.values,
			observerRuntime: hasExplicitObserverRuntime() ? effectiveObserverRuntime() : "api_http",
		},
		settingsState.envOverrides,
	);
const getObserverModelLabel = (): string =>
	getObserverModelLabelRaw(getSettingsViewState().renderState.values);
const getObserverModelTooltip = (): string =>
	getObserverModelTooltipRaw(getSettingsViewState().renderState.values);
const getObserverModelDescription = (): string =>
	getObserverModelDescriptionRaw(getSettingsViewState().renderState.values);
const hiddenUnlessAdvanced = (): boolean =>
	hiddenUnlessAdvancedRaw(getSettingsViewState().showAdvanced);

const { onTextInput, onSelectValueChange, onSwitchInput } = createSettingsEventHandlers({
	getTouchedKeys: () => settingsState.touchedKeys,
	getValues: () => getSettingsViewState().renderState.values,
	updateFormState,
	setDirty: (dirty) => setDirty(dirty),
	onValuesChanged: reconcileObserverRouting,
});

async function retryObserverApply(): Promise<void> {
	try {
		updateObserverApply(await api.applyObserverConfig());
	} catch {
		showGlobalNotice("Observer settings could not be applied. Retry from Settings.", "warning");
	}
}

async function refreshObserverApply(): Promise<void> {
	try {
		updateObserverApply(await api.loadConfig());
		renderObserverStatusBanner(await api.loadObserverStatus());
	} catch {
		showGlobalNotice("Observer status could not be refreshed. Try again.", "warning");
	}
}

function ObserverStatusBanner() {
	const status = settingsView.value.renderState.observerStatus as ObserverStatusShape | null;
	const apply = settingsState.observerApply;
	return (
		<>
			<ObserverStatusBannerComponent
				status={status}
				onOpenDiagnostics={openObserverDiagnosticsFromSettings}
			/>
			<ObserverApplyDetails
				status={apply}
				onRetry={() => void retryObserverApply()}
				onRefresh={() => void refreshObserverApply()}
			/>
		</>
	);
}

export function showGettingStartedFromSettings(): void {
	if (!settingsState.startPolling || !settingsState.refresh) return;
	closeSettings(settingsState.startPolling, settingsState.refresh);
	if (getSettingsViewState().open) return;
	reopenFirstRunGuide();
	document.getElementById("tabBtn-feed")?.click();
	focusFirstRunGuide();
}

export function openObserverDiagnosticsFromSettings(options: {
	severity: "error";
	subsystem: "observer";
}): void {
	if (!settingsState.startPolling || !settingsState.refresh) return;
	closeSettings(settingsState.startPolling, settingsState.refresh);
	if (getSettingsViewState().open) return;
	const trigger = $button("settingsButton");
	queueMicrotask(() => openDiagnosticsDrawer({ ...options, trigger }));
}

function effectiveTierProviders() {
	return {
		simple: String(settingsState.effectiveConfig.observer_simple_provider ?? "").trim(),
		rich: String(settingsState.effectiveConfig.observer_rich_provider ?? "").trim(),
	};
}

function SettingsDialogContent() {
	const view = settingsView.value;
	const values = view.renderState.values;
	const providerOptions = Array.from(
		new Set(
			view.renderState.providers.concat(values.observerProvider ? [values.observerProvider] : []),
		),
	)
		.sort((left, right) => left.localeCompare(right))
		.map((provider) => ({ label: provider, value: provider }));

	const panelProps: SettingsPanelProps = {
		values,
		effectiveObserverRuntime: effectiveObserverRuntime(values.observerRuntime),
		hasExplicitObserverRuntime: hasExplicitObserverRuntime(values.observerRuntime),
		allowAutomaticAuthChanges: canEditAutomaticAuth(values.observerRuntime),
		tierProviders: effectiveTierProviders(),
		observerMaxCharsDefault: String(state.configDefaults?.observer_max_chars || ""),
		modelDefaults: settingsState.observerModelDefaults ?? undefined,
		providerOptions,
		showAuthFile: values.observerAuthSource === "file",
		showAuthCommand: values.observerAuthSource === "command",
		showTieredRouting: values.observerTierRoutingEnabled,
		hiddenUnlessAdvanced,
		onTextInput,
		onSelectValueChange,
		onSwitchInput,
		getObserverModelLabel,
		getObserverModelTooltip,
		getObserverModelDescription,
		getObserverModelHint,
		protectedConfigHelp,
	};

	return (
		<SettingsModalContent
			panelProps={panelProps}
			activeTab={view.activeTab}
			showAdvanced={view.showAdvanced}
			renderState={view.renderState}
			settingsDirty={view.dirty}
			restartRequired={pendingRestartRequired()}
			onClose={() => {
				if (settingsState.startPolling && settingsState.refresh) {
					closeSettings(settingsState.startPolling, settingsState.refresh);
				}
			}}
			onSave={() => {
				if (settingsState.startPolling && settingsState.refresh) {
					void saveSettings(settingsState.startPolling, settingsState.refresh);
				}
			}}
			onActiveTabChange={setSettingsTab}
			onAdvancedToggle={onAdvancedToggle}
			onShowGettingStarted={showGettingStartedFromSettings}
			observerStatusBannerSlot={<ObserverStatusBanner />}
		/>
	);
}

function SettingsDialogShellBound() {
	return <SettingsDialogShell DialogContent={SettingsDialogContent} onClose={closeSettings} />;
}

function renderSettingsShell() {
	const mount = $("settingsDialogMount");
	if (!mount) return;
	render(<SettingsDialogShellBound />, mount);
	// Lucide icon replacement happens in the shell's open-state effect — the
	// Dialog renders children only while open, so createIcons() here would
	// no-op against the unmounted tree.
}

function ensureSettingsShell() {
	const mount = $("settingsDialogMount");
	if (!mount) return;
	if (settingsState.shellMounted) return;
	renderSettingsShell();
	settingsState.shellMounted = true;
}

export function openSettings(stopPolling: () => void) {
	completeFirstRunStep("settings-health");
	if (!settingsState.shellMounted) {
		ensureSettingsShell();
	}
	setSettingsOpen(true);
	settingsState.previouslyFocused = document.activeElement as HTMLElement | null;
	stopPolling();
}

export function closeSettings(startPolling: () => void, refreshCallback: () => void) {
	if (getSettingsViewState().dirty) {
		if (!globalThis.confirm("Discard unsaved changes?")) {
			setSettingsOpen(true);
			return;
		}
	}
	setSettingsOpen(false);
	hideHelpTooltip();
	const restoreTarget =
		settingsState.previouslyFocused && typeof settingsState.previouslyFocused.focus === "function"
			? settingsState.previouslyFocused
			: $button("settingsButton");
	restoreTarget?.focus();
	settingsState.previouslyFocused = null;
	settingsState.touchedKeys = new Set<string>();
	startPolling();
	refreshCallback();
}

export async function saveSettings(startPolling: () => void, refreshCallback: () => void) {
	const { renderState } = getSettingsViewState();
	if (renderState.isSaving) return;
	// A cancelled coordinator join puts the form back as it was before Save.
	const previousStatusText = renderState.statusText;
	updateRenderState({ isSaving: true, statusText: "Saving changes…" });

	try {
		const current = collectSettingsPayload({ allowUntouchedParseErrors: true });
		const changed = diffSettingsPayload({
			current,
			baseline: settingsState.baseline,
			envOverrides: settingsState.envOverrides,
			touchedKeys: settingsState.touchedKeys,
			isProtected: isProtectedConfigKey,
		});
		if (Object.keys(changed).length === 0) {
			updateRenderState({ isSaving: false, statusText: "No unsaved changes" });
			setDirty(false);
			closeSettings(startPolling, refreshCallback);
			return;
		}

		const result = await saveConfigWithJoinConfirmation(changed);
		if (result === null) {
			updateRenderState({ isSaving: false, statusText: previousStatusText });
			return;
		}
		const notice = buildSettingsNotice(result);
		updateRenderState({ isSaving: false, statusText: "Saved changes" });
		setDirty(false);
		closeSettings(startPolling, refreshCallback);
		showGlobalNotice(notice.message, notice.type);
	} catch (error) {
		const message = error instanceof Error ? error.message : "unknown error";
		updateRenderState({ isSaving: false, statusText: `Save failed: ${message}` });
	}
}

export function initSettings(
	stopPolling: () => void,
	startPolling: () => void,
	refreshCallback: () => void,
) {
	settingsState.startPolling = startPolling;
	settingsState.refresh = refreshCallback;
	ensureSettingsShell();

	const settingsButton = $button("settingsButton");
	settingsButton?.addEventListener("click", () => openSettings(stopPolling));
}
