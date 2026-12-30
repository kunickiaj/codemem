import { type ComponentChildren, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type LegacyTeamSetupAccessDeltaV1,
	type LegacyTeamSetupActionGateV1,
	LegacyTeamSetupApiError,
	type LegacyTeamSetupDetailResponseV1,
	type LegacyTeamSetupDeviceV1,
	type LegacyTeamSetupErrorCode,
	type LegacyTeamSetupIdentityChoiceV1,
	type LegacyTeamSetupProjectV1,
} from "../lib/api";

const dialogControls = vi.hoisted(() => ({
	onCloseAutoFocus: undefined as undefined | ((event: { preventDefault: () => void }) => void),
	onOpenAutoFocus: undefined as undefined | ((event: { preventDefault: () => void }) => void),
	onOpenChange: undefined as undefined | ((open: boolean) => void),
}));

vi.mock("../components/primitives/radix-dialog", () => ({
	RadixDialog: (props: {
		children?: ComponentChildren;
		contentId: string;
		onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
		onOpenAutoFocus?: (event: { preventDefault: () => void }) => void;
		onOpenChange: (open: boolean) => void;
		open: boolean;
	}) => {
		dialogControls.onCloseAutoFocus = props.onCloseAutoFocus;
		dialogControls.onOpenAutoFocus = props.onOpenAutoFocus;
		dialogControls.onOpenChange = props.onOpenChange;
		return props.open ? (
			<div id={props.contentId} role="dialog">
				{props.children}
			</div>
		) : null;
	},
	RadixDialogTitle: (props: { children?: ComponentChildren; id?: string; tabIndex?: number }) => (
		<h2 {...props}>{props.children}</h2>
	),
}));

import {
	type LegacyTeamSetupDialogDependencies,
	mountLegacyTeamSetupDialog,
	openLegacyTeamSetup,
} from "./legacy-team-setup-dialog";
import { LegacyTeamSetupDialogView } from "./legacy-team-setup-dialog-view";
import type { SetupEffect } from "./legacy-team-setup-effects";
import {
	createSetupSessionState,
	type OpenSetupSessionState,
	reduceSetupSession,
} from "./legacy-team-setup-session";

const identities: LegacyTeamSetupIdentityChoiceV1[] = [
	{ identityRef: "identity-ref-alex", displayName: "Alex" },
	{ identityRef: "identity-ref-sam", displayName: "Sam" },
];

function device(overrides: Partial<LegacyTeamSetupDeviceV1> = {}): LegacyTeamSetupDeviceV1 {
	const value = {
		deviceRef: "device-ref-one",
		displayName: "Work laptop",
		enabled: true,
		existingIdentityRef: null,
		suggestedIdentityRef: "identity-ref-alex",
		verifiedEvidenceKind: null,
		decision: "unresolved",
		targetIdentityRef: null,
		expectation: { kind: "absent" },
		...overrides,
	} as Omit<LegacyTeamSetupDeviceV1, "actions">;
	const enabled = { enabled: true, blockedReason: null } as const;
	const inactive = { enabled: false, blockedReason: "device_inactive" } as const;
	const assignmentEvidenceInactive =
		value.expectation.kind === "existing" && value.verifiedEvidenceKind !== "active_assignment";
	const assignmentGate: LegacyTeamSetupActionGateV1 = !value.enabled
		? inactive
		: assignmentEvidenceInactive
			? { enabled: false, blockedReason: "assignment_evidence_inactive" as const }
			: enabled;
	return {
		...value,
		actions: {
			assignIdentity: assignmentGate,
			include: value.enabled
				? assignmentEvidenceInactive
					? { enabled: false, blockedReason: "assignment_evidence_inactive" }
					: value.targetIdentityRef
						? enabled
						: { enabled: false, blockedReason: "assignment_required" }
				: inactive,
			exclude: value.enabled ? enabled : inactive,
			remove: value.enabled ? { enabled: false, blockedReason: "device_active" } : enabled,
			clearDecision:
				value.decision === "unresolved"
					? { enabled: false, blockedReason: "decision_unresolved" }
					: enabled,
		},
	};
}

function project(overrides: Partial<LegacyTeamSetupProjectV1> = {}): LegacyTeamSetupProjectV1 {
	const value = {
		projectRef: "project-ref-one",
		displayName: "Legacy Project",
		resolution: "unresolved",
		canonicalProjectRef: null,
		resolvedProjectRef: null,
		mappingChoices: [
			{ resolvedProjectRef: "resolved-project-alpha", displayName: "Project Alpha" },
			{ resolvedProjectRef: "resolved-project-beta", displayName: "Project Beta" },
		],
		...overrides,
	} as Omit<LegacyTeamSetupProjectV1, "actions">;
	return {
		...value,
		actions: {
			map:
				value.resolution === "deterministic"
					? { enabled: false, blockedReason: "automatic_mapping" }
					: { enabled: true, blockedReason: null },
		},
	};
}

function detail({
	canFinish = false,
	conflictState = null,
	draftState = "in_progress",
	attemptId = "opaque-attempt",
	accessDelta,
	devices,
	identityChoices = [],
	projects,
	unresolvedDeviceCount = 0,
	unresolvedProjectCount = 0,
	viewerAccessDeltaDigest = "opaque-viewer-access-digest",
}: {
	canFinish?: boolean;
	conflictState?: LegacyTeamSetupErrorCode | null;
	draftState?: "needs_setup" | "in_progress" | "stale" | "completed";
	attemptId?: string;
	accessDelta?: LegacyTeamSetupAccessDeltaV1;
	devices?: LegacyTeamSetupDeviceV1[];
	identityChoices?: LegacyTeamSetupIdentityChoiceV1[];
	projects?: LegacyTeamSetupProjectV1[];
	unresolvedDeviceCount?: number;
	unresolvedProjectCount?: number;
	viewerAccessDeltaDigest?: string;
} = {}): LegacyTeamSetupDetailResponseV1 {
	const base = {
		version: 1 as const,
		candidate: {
			candidateRef: "opaque-candidate",
			displayName: "Example Team",
			status: "in_progress" as const,
			deviceCount: devices?.length ?? 3,
			projectCount: projects?.length ?? 0,
			unresolvedDeviceCount,
			unresolvedProjectCount,
		},
		attemptId,
		unresolvedDeviceCount,
		unresolvedProjectCount,
		devices: devices ?? [],
		projects: projects ?? [],
		identityChoices,
	};
	if (draftState === "completed") {
		return {
			...base,
			state: "completed",
			devices: base.devices.map((item) => ({
				...item,
				actions: {
					assignIdentity: { enabled: false, blockedReason: "setup_completed" },
					include: { enabled: false, blockedReason: "setup_completed" },
					exclude: { enabled: false, blockedReason: "setup_completed" },
					remove: { enabled: false, blockedReason: "setup_completed" },
					clearDecision: { enabled: false, blockedReason: "setup_completed" },
				},
			})),
			projects: base.projects.map((item) => ({
				...item,
				actions: { map: { enabled: false, blockedReason: "setup_completed" } },
			})),
			actions: {
				refresh: { enabled: false, blockedReason: "setup_completed" },
				finish: { enabled: false, blockedReason: "setup_completed" },
			},
		};
	}
	if (draftState === "stale" || (conflictState && conflictState !== "team_setup_incomplete")) {
		return {
			...base,
			state: "unavailable",
			unavailableReason: conflictState ?? "team_setup_roster_changed",
			actions: {
				refresh: { enabled: true, blockedReason: null },
				finish: { enabled: false, blockedReason: "setup_unavailable" },
			},
			devices: base.devices.map((item) => ({
				...item,
				actions: {
					assignIdentity: { enabled: false, blockedReason: "setup_unavailable" },
					include: { enabled: false, blockedReason: "setup_unavailable" },
					exclude: { enabled: false, blockedReason: "setup_unavailable" },
					remove: { enabled: false, blockedReason: "setup_unavailable" },
					clearDecision: { enabled: false, blockedReason: "setup_unavailable" },
				},
			})),
			projects: base.projects.map((item) => ({
				...item,
				actions: { map: { enabled: false, blockedReason: "setup_unavailable" } },
			})),
		};
	}
	return canFinish
		? {
				...base,
				state: "ready_to_finish",
				actions: {
					refresh: { enabled: true, blockedReason: null },
					finish: { enabled: true, blockedReason: null },
				},
				finishDigest: "opaque-finish-digest",
				accessDeltaDigest: "opaque-access-digest",
				viewerAccessDeltaDigest,
				accessDelta: accessDelta ?? {
					teamChanges: [],
					membershipChanges: [],
					projectChanges: [],
					recipientChanges: [],
					deviceAccessChanges: [],
				},
			}
		: {
				...base,
				state: "reviewing",
				actions: {
					refresh: { enabled: true, blockedReason: null },
					finish: { enabled: false, blockedReason: "setup_incomplete" },
				},
			};
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});
	return { promise, reject, resolve };
}

function setup(
	input:
		| LegacyTeamSetupDialogDependencies["loadDetail"]
		| (Partial<LegacyTeamSetupDialogDependencies> & {
				loadDetail: LegacyTeamSetupDialogDependencies["loadDetail"];
		  }),
) {
	document.body.innerHTML = `
		<button class="tab-btn" id="tabBtn-sharing" aria-current="page">Sharing</button>
		<section id="team-setup-panel"><button id="team-setup-trigger">Continue setup</button></section>
		<div id="legacyTeamSetupMount"></div>
	`;
	const mount = document.getElementById("legacyTeamSetupMount");
	const trigger = document.getElementById("team-setup-trigger");
	if (!(mount instanceof HTMLElement) || !(trigger instanceof HTMLButtonElement)) {
		throw new Error("Team setup test fixture missing");
	}
	const overrides = typeof input === "function" ? { loadDetail: input } : input;
	act(() => mountLegacyTeamSetupDialog(mount, overrides));
	trigger.focus();
	act(() => {
		openLegacyTeamSetup("opaque-candidate");
	});
	return { mount, trigger };
}

function busyViewSession(errors: OpenSetupSessionState["errors"]): OpenSetupSessionState {
	let session = reduceSetupSession(createSetupSessionState(), {
		type: "open",
		candidateRef: "opaque-candidate",
	});
	if (session.status !== "open") throw new Error("expected open session");
	const load = session.commands[0];
	if (!load) throw new Error("expected load command");
	session = reduceSetupSession(session, {
		type: "effect_outcome",
		outcome: {
			status: "success",
			generation: load.generation,
			id: load.id,
			kind: load.kind,
			view: detail(),
		},
	});
	if (session.status !== "open") throw new Error("expected loaded session");
	session = reduceSetupSession(session, { type: "refresh" });
	if (session.status !== "open") throw new Error("expected refreshing session");
	return { ...session, errors };
}

function button(label: string): HTMLButtonElement {
	const match = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
		(candidate) => candidate.textContent === label,
	);
	if (!match) throw new Error(`button missing: ${label}`);
	return match;
}

async function confirmFinish(): Promise<HTMLInputElement> {
	await vi.waitFor(() => expect(document.body.textContent).toContain("Finish Team setup"));
	const confirmation = document.querySelector<HTMLInputElement>(
		".legacy-team-setup-confirmation input",
	);
	if (!confirmation) throw new Error("finish confirmation missing");
	confirmation.checked = true;
	act(() => {
		confirmation.dispatchEvent(new Event("change", { bubbles: true }));
	});
	return confirmation;
}

afterEach(() => {
	const mount = document.getElementById("legacyTeamSetupMount");
	if (mount) act(() => render(null, mount));
	document.body.innerHTML = "";
	vi.clearAllMocks();
	dialogControls.onCloseAutoFocus = undefined;
	dialogControls.onOpenAutoFocus = undefined;
	dialogControls.onOpenChange = undefined;
});

/** A review that only stops legacy default sharing, so finishing it is styled as a removal. */
function expectRemovalOnlyReview(text: string) {
	for (const line of [
		"No new access will be added",
		"removes legacy default sharing for Example Team",
		"2 devices will stop receiving memories shared only through that default",
		"Project-scoped access is unchanged across 2 reviewed Projects",
		"Stop using legacy default sharing for SRE",
		"Dustin Airbnb stops inheriting legacy default sharing",
	])
		expect(text).toContain(line);
	expect(document.querySelector(".sync-dialog-confirm")?.classList).toContain("danger");
}

describe("legacy Team setup dialog", () => {
	it("registers the opener before mount returns", () => {
		document.body.innerHTML = '<div id="legacyTeamSetupMount"></div>';
		const mount = document.getElementById("legacyTeamSetupMount");
		if (!(mount instanceof HTMLElement)) throw new Error("Team setup mount missing");

		let handled = false;
		act(() => {
			mountLegacyTeamSetupDialog(mount, { loadDetail: vi.fn().mockResolvedValue(detail()) });
			handled = openLegacyTeamSetup("opaque-candidate");
		});

		expect(handled).toBe(true);
	});

	it("opens with loading state and selects Devices from authoritative detail", async () => {
		const pending = deferred<LegacyTeamSetupDetailResponseV1>();
		const loadDetail = vi.fn().mockReturnValue(pending.promise);
		setup(loadDetail);

		expect(loadDetail).toHaveBeenCalledWith("opaque-candidate");
		expect(document.body.textContent).toContain("Loading the latest Team setup details");
		expect(document.querySelector(".legacy-team-setup-card")?.getAttribute("aria-busy")).toBe(
			"true",
		);

		pending.resolve(
			detail({
				devices: [
					device(),
					device({ deviceRef: "device-ref-two", displayName: "Second laptop" }),
					device({ deviceRef: "device-ref-three", decision: "excluded" }),
				],
				unresolvedDeviceCount: 2,
				unresolvedProjectCount: 1,
			}),
		);
		await vi.waitFor(() => {
			expect(document.body.textContent).toContain("Set up Example Team");
			expect(document.body.textContent).toContain("2 of 3 Team devices");
		});
		expect(document.querySelector('button[aria-current="step"]')?.textContent).toBe("Devices");
		expect(document.querySelector('[role="alert"]')).toBeNull();
		const projectsButton = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent === "Projects",
		);
		expect(projectsButton?.disabled).toBe(false);
		expect(projectsButton?.getAttribute("aria-disabled")).toBe("true");
		expect(projectsButton?.getAttribute("aria-describedby")).toBe(
			"legacy-team-setup-block-devices",
		);
		expect(document.getElementById("legacy-team-setup-block-devices")?.textContent).toContain(
			"Finish the device decisions",
		);
		act(() => projectsButton?.click());
		expect(document.querySelector('button[aria-current="step"]')?.textContent).toBe("Devices");
		expect(document.activeElement?.id).toBe("legacy-team-device-row-0");
		expect(document.body.textContent).toContain(
			"Finish the device decisions before mapping Projects.",
		);
	});

	it("moves blocked Review navigation to the unresolved Projects step", async () => {
		setup(vi.fn().mockResolvedValue(detail({ projects: [project()], unresolvedProjectCount: 1 })));
		await vi.waitFor(() => {
			expect(document.querySelector('button[aria-current="step"]')?.textContent).toBe("Projects");
		});
		act(() => button("Devices").click());
		expect(document.querySelector('button[aria-current="step"]')?.textContent).toBe("Devices");

		act(() => button("Review").click());
		await vi.waitFor(() => {
			expect(document.querySelector('button[aria-current="step"]')?.textContent).toBe("Projects");
			expect(document.activeElement?.id).toBe("legacy-team-project-row-0");
		});
		expect(document.body.textContent).toContain(
			"Finish the Project mappings before reviewing access.",
		);
	});

	it("moves to Projects after the final device decision when deterministic Projects remain", async () => {
		// Arrange
		const deterministicProject = project({
			canonicalProjectRef: "opaque-canonical-project",
			mappingChoices: [],
			resolution: "deterministic",
			resolvedProjectRef: "opaque-resolved-project",
		});
		const loadDetail = vi
			.fn()
			.mockResolvedValue(
				detail({ devices: [device()], identityChoices: identities, unresolvedDeviceCount: 1 }),
			);
		const saved = detail({
			devices: [device({ decision: "excluded", suggestedIdentityRef: null })],
			projects: [deterministicProject],
			unresolvedProjectCount: 0,
		});
		setup({ loadDetail, saveDecision: vi.fn().mockResolvedValue(saved) });
		await vi.waitFor(() => expect(document.body.textContent).toContain("Work laptop"));

		// Act
		act(() => button("Exclude").click());

		// Assert
		await vi.waitFor(() => {
			expect(document.querySelector('button[aria-current="step"]')?.textContent).toBe("Projects");
		});
		expect(document.body.textContent).toContain("Review Projects");
		expect(document.body.textContent).not.toContain("Review and finish");
		expect(loadDetail).toHaveBeenCalledTimes(1);
	});

	it("renders explicit numbered step hooks with list and current-step semantics", async () => {
		// Arrange
		setup(vi.fn().mockResolvedValue(detail({ devices: [device()], unresolvedDeviceCount: 1 })));

		// Act
		const steps = await vi.waitFor(() => {
			const match = document.querySelector<HTMLElement>(".legacy-team-setup-steps");
			if (!match) throw new Error("ordered Team setup steps missing");
			return match;
		});

		// Assert
		expect(steps.getAttribute("aria-label")).toBe("Team setup steps");
		expect(steps.getAttribute("role")).toBe("list");
		const items = [...steps.children];
		expect(items).toHaveLength(3);
		expect(items.every((item) => item.classList.contains("legacy-team-setup-step"))).toBe(true);
		expect(items.every((item) => item.getAttribute("role") === "listitem")).toBe(true);
		expect(
			items.map((item) =>
				item.querySelector(".legacy-team-setup-step-number")?.textContent?.trim(),
			),
		).toEqual(["1", "2", "3"]);
		expect(steps.querySelectorAll('button[aria-current="step"]')).toHaveLength(1);
		expect(steps.querySelector('button[aria-current="step"]')?.textContent).toContain("Devices");
		expect(
			[...steps.querySelectorAll<HTMLButtonElement>("button")].map((step) =>
				step.getAttribute("aria-label"),
			),
		).toEqual(["Step 1: Devices", "Step 2: Projects", "Step 3: Review"]);
	});

	it("opens an unfinished ready draft on Projects before Review", async () => {
		const deterministicProject = project({
			canonicalProjectRef: "opaque-canonical-project",
			mappingChoices: [],
			resolution: "deterministic",
			resolvedProjectRef: "opaque-resolved-project",
		});
		setup(
			vi.fn().mockResolvedValue(
				detail({
					canFinish: true,
					projects: [deterministicProject],
					unresolvedDeviceCount: 0,
					unresolvedProjectCount: 0,
				}),
			),
		);

		await vi.waitFor(() => {
			expect(document.querySelector('button[aria-current="step"]')?.textContent).toBe("Projects");
		});
		expect(document.body.textContent).toContain("Review Projects");
		expect(document.body.textContent).not.toContain("Review and finish");
		expect(button("Continue to Review").getAttribute("aria-describedby")).toContain(
			"legacy-team-project-continue-help",
		);
		expect(document.getElementById("legacy-team-project-continue-help")?.textContent).toContain(
			"exact people, devices, and Projects",
		);
		act(() => button("Continue to Review").click());
		expect(document.querySelector('button[aria-current="step"]')?.textContent).toBe("Review");
		expect(document.body.textContent).toContain("Review and finish");
		expect(document.body.textContent).toContain(
			"Review device ownership and Project access before this Team can be used for sharing",
		);
		expect(document.body.textContent).not.toMatch(/confirmation evidence|server-provided work/i);
	});

	it("puts the one unresolved SRE device first and marks it as actionable", async () => {
		const includedDevices = ["Air", "Mini", "NAS", "Pi", "Workstation"].map((displayName, index) =>
			device({
				deviceRef: `included-device-${index}`,
				displayName,
				decision: "included",
				suggestedIdentityRef: null,
				targetIdentityRef: "identity-ref-alex",
			}),
		);
		const sarvar = device({
			deviceRef: "sarvar-device",
			displayName: "Sarvar",
			suggestedIdentityRef: "identity-ref-sam",
		});
		setup(
			vi.fn().mockResolvedValue(
				detail({
					devices: [...includedDevices, sarvar],
					identityChoices: identities,
					unresolvedDeviceCount: 1,
				}),
			),
		);

		const rows = await vi.waitFor(() => {
			const matches = [...document.querySelectorAll<HTMLElement>(".legacy-team-device-row")];
			if (matches.length !== 6) throw new Error("SRE device rows not ready");
			return matches;
		});
		const highlighted = rows.filter((row) =>
			row.classList.contains("legacy-team-setup-row-needs-attention"),
		);

		expect(rows[0]?.querySelector("legend")?.textContent).toBe("Sarvar");
		expect(highlighted).toHaveLength(1);
		expect(highlighted[0]?.textContent).toContain("Needs attention");
		const exclude = [...(highlighted[0]?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
			(candidate) => candidate.textContent === "Exclude",
		);
		expect(exclude?.getAttribute("aria-disabled")).toBeNull();
	});

	it("explains unavailable setup states visibly and programmatically", async () => {
		setup(
			vi.fn().mockResolvedValue(
				detail({
					conflictState: "team_setup_roster_unavailable",
					devices: [device()],
					identityChoices: identities,
					unresolvedDeviceCount: 1,
				}),
			),
		);

		const alert = await vi.waitFor(() => {
			const match = document.getElementById("legacy-team-setup-error");
			if (!match) throw new Error("unavailable explanation missing");
			return match;
		});
		const select = document.querySelector<HTMLSelectElement>(".legacy-team-device-select");

		expect(alert.textContent).toContain("temporarily unavailable");
		expect(select).toBeNull();
		expect(document.getElementById("legacy-team-setup-retry")?.textContent).toContain(
			"Retry loading current setup",
		);
	});

	it("explains when an unresolved Project has no safe mapping action", async () => {
		const unavailableProject: LegacyTeamSetupProjectV1 = {
			...project(),
			actions: { map: { enabled: false, blockedReason: "mapping_unavailable" } },
		};
		setup(
			vi
				.fn()
				.mockResolvedValue(detail({ projects: [unavailableProject], unresolvedProjectCount: 1 })),
		);

		const select = await vi.waitFor(() => {
			const match = document.querySelector<HTMLSelectElement>(".legacy-team-project-select");
			if (!match) throw new Error("Project mapping control missing");
			return match;
		});
		const descriptionIds = select.getAttribute("aria-describedby")?.split(" ") ?? [];

		expect(select.disabled).toBe(true);
		expect(descriptionIds).toHaveLength(1);
		expect(document.getElementById(descriptionIds[0] ?? "")?.textContent).toContain(
			"No safe Project mapping is available",
		);
	});

	it("does not describe an unavailable setup as missing Project mappings", async () => {
		setup(
			vi.fn().mockResolvedValue(
				detail({
					conflictState: "team_setup_roster_unavailable",
					projects: [project()],
					unresolvedProjectCount: 1,
				}),
			),
		);

		await vi.waitFor(() =>
			expect(document.getElementById("legacy-team-setup-error")).not.toBeNull(),
		);
		expect(document.body.textContent).not.toContain("No safe Project mapping is available");
	});

	it("returns a ready draft to Projects when the dialog is reopened", async () => {
		const readyDetail = detail({
			canFinish: true,
			projects: [
				project({
					mappingChoices: [],
					resolution: "deterministic",
					resolvedProjectRef: "opaque-resolved-project",
				}),
			],
		});
		const loadDetail = vi.fn().mockResolvedValue(readyDetail);
		setup({ loadDetail });

		await vi.waitFor(() => expect(document.body.textContent).toContain("Review Projects"));
		act(() => button("Continue to Review").click());
		expect(document.body.textContent).toContain("Review and finish");
		act(() => button("Close").click());
		act(() => {
			openLegacyTeamSetup("opaque-candidate");
		});

		await vi.waitFor(() => {
			expect(document.querySelector('button[aria-current="step"]')?.textContent).toBe("Projects");
		});
		expect(loadDetail).toHaveBeenCalledTimes(2);
	});

	it("treats incomplete setup as normal progress rather than changed state", async () => {
		setup(
			vi.fn().mockResolvedValue(
				detail({
					conflictState: "team_setup_incomplete",
					unresolvedDeviceCount: 2,
					unresolvedProjectCount: 1,
				}),
			),
		);

		await vi.waitFor(() => expect(document.body.textContent).toContain("2 of 3 Team devices"));
		expect(document.querySelector('[role="alert"]')).toBeNull();
		expect(document.body.textContent).not.toContain("changed since it was last reviewed");
	});

	it("selects Projects, Review, and completion from fresh server state", async () => {
		const onCompleted = vi.fn().mockRejectedValue(new Error("private refresh failure"));
		const loadDetail = vi
			.fn()
			.mockResolvedValueOnce(detail({ unresolvedProjectCount: 1 }))
			.mockResolvedValueOnce(detail({ canFinish: true }))
			.mockResolvedValueOnce(detail({ draftState: "completed" }));
		const { trigger } = setup({ loadDetail, onCompleted });

		await vi.waitFor(() => {
			expect(document.querySelector('button[aria-current="step"]')?.textContent).toBe("Projects");
		});
		act(() =>
			document.querySelector<HTMLButtonElement>(".legacy-team-setup-actions button")?.click(),
		);
		trigger.focus();
		act(() => {
			openLegacyTeamSetup("opaque-candidate");
		});
		await vi.waitFor(() => {
			expect(document.querySelector('button[aria-current="step"]')?.textContent).toBe("Review");
		});
		act(() =>
			document.querySelector<HTMLButtonElement>(".legacy-team-setup-actions button")?.click(),
		);
		trigger.focus();
		act(() => {
			openLegacyTeamSetup("opaque-candidate");
		});
		await vi.waitFor(() => {
			expect(document.body.textContent).toContain("Team setup complete");
			expect(document.body.textContent).toContain(
				"Sharing or Projects could not be refreshed; use that view's Refresh control.",
			);
		});
		expect(document.querySelector(".legacy-team-setup-steps")).toBeNull();
		expect(loadDetail).toHaveBeenCalledTimes(3);
		expect(onCompleted).toHaveBeenCalledTimes(1);
		expect(document.body.textContent).not.toContain("private refresh failure");
	});

	it("shows safe error copy and retries without exposing exception text", async () => {
		const retry = deferred<LegacyTeamSetupDetailResponseV1>();
		const loadDetail = vi
			.fn()
			.mockRejectedValueOnce(new Error("private coordinator response"))
			.mockReturnValueOnce(retry.promise);
		setup(loadDetail);

		await vi.waitFor(() => {
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(
				"temporarily unavailable",
			);
		});
		expect(document.body.textContent).not.toContain("private coordinator response");

		const retryButton = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent === "Retry",
		);
		retryButton?.focus();
		act(() => retryButton?.click());
		expect(retryButton?.disabled).toBe(false);
		expect(retryButton?.getAttribute("aria-disabled")).toBe("true");
		expect(document.activeElement).toBe(retryButton);
		expect(document.querySelector('[role="alert"]')?.textContent).toContain(
			"temporarily unavailable",
		);
		retry.resolve(detail({ unresolvedProjectCount: 1 }));
		await vi.waitFor(() => expect(document.body.textContent).toContain("Review Projects"));
		expect(document.activeElement?.id).toBe("legacy-team-setup-step-projects");
		expect(loadDetail).toHaveBeenCalledTimes(2);
	});

	it("directs roster-unavailable recovery to coordinator connection and settings", async () => {
		setup(
			vi.fn().mockRejectedValue(new LegacyTeamSetupApiError(503, "team_setup_roster_unavailable")),
		);

		await vi.waitFor(() => {
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(
				"Check the coordinator connection and settings, then refresh.",
			);
		});
		expect(document.querySelector('[role="alert"]')?.textContent).toContain(
			"temporarily unavailable",
		);
		expect(document.body.textContent).not.toContain("team_setup_roster_unavailable");
	});

	it.each([
		[
			"team_setup_completion_unavailable",
			"Team setup completion could not be checked",
			"Check the coordinator connection and settings, then retry",
		],
		[
			"team_setup_completion_conflict",
			"Another device completed this Team with different reviewed details",
			"Retry to load the completed setup",
		],
		[
			"team_setup_completion_invalid",
			"The completed Team setup could not be verified",
			"check the coordinator connection and settings if the problem continues",
		],
	] as const)("shows recovery copy without exposing %s", async (errorCode, summary, recovery) => {
		// Arrange
		setup(vi.fn().mockResolvedValue(detail({ conflictState: errorCode })));

		// Act
		await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());

		// Assert
		const text = document.querySelector('[role="alert"]')?.textContent ?? "";
		expect(text).toContain(summary);
		expect(text).toContain(recovery);
		expect(document.body.textContent).not.toContain(errorCode);
	});

	it("uses changed-state copy for stale API errors and stale detail", async () => {
		const loadDetail = vi
			.fn()
			.mockRejectedValueOnce(new LegacyTeamSetupApiError(409, "team_setup_conflict"));
		const refreshCandidate = vi
			.fn()
			.mockResolvedValueOnce(detail({ draftState: "stale", unresolvedProjectCount: 1 }))
			.mockResolvedValueOnce(detail({ unresolvedProjectCount: 1 }));
		setup({ loadDetail, refreshCandidate });

		await vi.waitFor(() =>
			expect(document.body.textContent).toContain("changed since it was last reviewed"),
		);
		expect(document.querySelector('[role="alert"]')).not.toBeNull();
		act(() => {
			document.getElementById("legacy-team-setup-retry")?.click();
		});
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain("Current setup details are unavailable"),
		);
		expect(refreshCandidate).toHaveBeenCalledTimes(1);
		expect(document.querySelector('[role="alert"]')?.textContent).toContain(
			"changed since it was last reviewed",
		);
		expect(document.getElementById("legacy-team-setup-retry")).not.toBeNull();
		await vi.waitFor(() =>
			expect(
				document.getElementById("legacy-team-setup-retry")?.getAttribute("aria-disabled"),
			).toBeNull(),
		);
		act(() => {
			document.getElementById("legacy-team-setup-retry")?.click();
		});
		await vi.waitFor(() => expect(refreshCandidate).toHaveBeenCalledTimes(2));
		expect(loadDetail).toHaveBeenCalledTimes(1);
	});

	it("persists an identity assignment with exact expectation evidence", async () => {
		const initialDevice = device({
			existingIdentityRef: "identity-ref-alex",
			suggestedIdentityRef: null,
			verifiedEvidenceKind: "active_assignment",
			expectation: {
				kind: "existing",
				assignmentVersion: 7,
				identityRef: "identity-ref-alex",
			},
		});
		const refreshedDevice = device({
			...initialDevice,
			targetIdentityRef: "identity-ref-sam",
		});
		const loadDetail = vi
			.fn()
			.mockResolvedValue(
				detail({ devices: [initialDevice], identityChoices: identities, unresolvedDeviceCount: 1 }),
			);
		const saveAssignment = vi.fn().mockResolvedValue(
			detail({
				devices: [refreshedDevice],
				identityChoices: identities,
				unresolvedDeviceCount: 1,
			}),
		);
		setup({ loadDetail, saveAssignment });

		const select = await vi.waitFor(() => {
			const match = document.querySelector<HTMLSelectElement>(".legacy-team-device-select");
			if (!match) throw new Error("identity select missing");
			return match;
		});
		select.value = "identity-ref-sam";
		act(() => {
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(saveAssignment).not.toHaveBeenCalled();
		act(() => button("Save assignment").click());

		await vi.waitFor(() => {
			expect(saveAssignment).toHaveBeenCalledWith("opaque-candidate", "device-ref-one", {
				attemptId: "opaque-attempt",
				targetIdentityRef: "identity-ref-sam",
				expectation: {
					kind: "existing",
					assignmentVersion: 7,
					identityRef: "identity-ref-alex",
				},
			});
			expect(document.querySelector<HTMLSelectElement>(".legacy-team-device-select")?.value).toBe(
				"identity-ref-sam",
			);
			expect(loadDetail).toHaveBeenCalledTimes(1);
		});
	});

	it("lets users confirm an existing assignment before including its device", async () => {
		const initialDevice = device({
			existingIdentityRef: "identity-ref-alex",
			suggestedIdentityRef: null,
			verifiedEvidenceKind: "active_assignment",
			expectation: {
				kind: "existing",
				assignmentVersion: 7,
				identityRef: "identity-ref-alex",
			},
		});
		const loadDetail = vi
			.fn()
			.mockResolvedValue(
				detail({ devices: [initialDevice], identityChoices: identities, unresolvedDeviceCount: 1 }),
			);
		const saveAssignment = vi.fn().mockResolvedValue(
			detail({
				devices: [device({ ...initialDevice, targetIdentityRef: "identity-ref-alex" })],
				identityChoices: identities,
				unresolvedDeviceCount: 1,
			}),
		);
		setup({ loadDetail, saveAssignment });

		await vi.waitFor(() => {
			expect(document.querySelector<HTMLSelectElement>(".legacy-team-device-select")?.value).toBe(
				"identity-ref-alex",
			);
		});
		expect(button("Save assignment").getAttribute("aria-disabled")).toBeNull();
		expect(button("Include").getAttribute("aria-disabled")).toBe("true");
		act(() => button("Save assignment").click());

		await vi.waitFor(() => {
			expect(saveAssignment).toHaveBeenCalledWith("opaque-candidate", "device-ref-one", {
				attemptId: "opaque-attempt",
				targetIdentityRef: "identity-ref-alex",
				expectation: initialDevice.expectation,
			});
			expect(loadDetail).toHaveBeenCalledTimes(1);
			expect(button("Include").getAttribute("aria-disabled")).toBeNull();
		});
	});

	it("blocks Include while a different selected assignment is unsaved", async () => {
		const savedDevice = device({
			existingIdentityRef: "identity-ref-alex",
			suggestedIdentityRef: null,
			verifiedEvidenceKind: "active_assignment",
			targetIdentityRef: "identity-ref-alex",
			expectation: {
				kind: "existing",
				assignmentVersion: 7,
				identityRef: "identity-ref-alex",
			},
		});
		const saveDecision = vi.fn();
		setup({
			loadDetail: vi
				.fn()
				.mockResolvedValue(
					detail({ devices: [savedDevice], identityChoices: identities, unresolvedDeviceCount: 1 }),
				),
			saveDecision,
		});

		const select = await vi.waitFor(() => {
			const match = document.querySelector<HTMLSelectElement>(".legacy-team-device-select");
			if (!match) throw new Error("identity select missing");
			return match;
		});
		expect(button("Include").getAttribute("aria-disabled")).toBeNull();
		select.value = "identity-ref-sam";
		act(() => {
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});

		expect(button("Include").getAttribute("aria-disabled")).toBe("true");
		const includeDescription = button("Include").getAttribute("aria-describedby") ?? "";
		expect(
			includeDescription
				.split(" ")
				.map((id) => document.getElementById(id)?.textContent)
				.join(" "),
		).toContain("Save the selected person assignment");
		act(() => button("Include").click());
		expect(saveDecision).not.toHaveBeenCalled();
	});

	it("blocks assignment and Include when the existing assignment evidence is inactive", async () => {
		const saveAssignment = vi.fn();
		const saveDecision = vi.fn();
		setup({
			loadDetail: vi.fn().mockResolvedValue(
				detail({
					devices: [
						device({
							existingIdentityRef: "identity-ref-alex",
							suggestedIdentityRef: null,
							targetIdentityRef: "identity-ref-alex",
							expectation: {
								kind: "existing",
								assignmentVersion: 7,
								identityRef: "identity-ref-alex",
							},
						}),
					],
					identityChoices: identities,
					unresolvedDeviceCount: 1,
				}),
			),
			saveAssignment,
			saveDecision,
		});

		await vi.waitFor(() => expect(document.body.textContent).toContain("Current assignment: Alex"));
		expect(button("Save assignment").getAttribute("aria-disabled")).toBe("true");
		expect(button("Include").getAttribute("aria-disabled")).toBe("true");
		expect(document.body.textContent).toContain("Reconcile this device in Devices or exclude it");
		act(() => {
			button("Save assignment").click();
			button("Include").click();
		});
		expect(saveAssignment).not.toHaveBeenCalled();
		expect(saveDecision).not.toHaveBeenCalled();
	});

	it("blocks assignment and inclusion when the selected person is unavailable", async () => {
		const unavailableAssignment = {
			existingIdentityRef: "identity-ref-missing",
			suggestedIdentityRef: "identity-ref-missing",
			verifiedEvidenceKind: "active_assignment" as const,
			expectation: {
				kind: "existing" as const,
				assignmentVersion: 7,
				identityRef: "identity-ref-missing",
			},
		};
		const saveAssignment = vi.fn();
		const saveDecision = vi.fn();
		setup({
			loadDetail: vi.fn().mockResolvedValue(
				detail({
					devices: [
						device({ ...unavailableAssignment, displayName: "Unsaved device" }),
						device({
							...unavailableAssignment,
							deviceRef: "device-ref-two",
							displayName: "Saved device",
							targetIdentityRef: "identity-ref-missing",
						}),
					],
					identityChoices: identities,
					unresolvedDeviceCount: 2,
				}),
			),
			saveAssignment,
			saveDecision,
		});

		const rows = await vi.waitFor(() => {
			const matches = [
				...document.querySelectorAll<HTMLFieldSetElement>(".legacy-team-device-row"),
			];
			if (matches.length !== 2) throw new Error("device rows missing");
			return matches;
		});
		const action = (row: HTMLFieldSetElement, label: string) =>
			[...row.querySelectorAll<HTMLButtonElement>("button")].find(
				(candidate) => candidate.textContent === label,
			);
		const save = action(rows[0], "Save assignment");
		const include = action(rows[1], "Include");
		expect(rows[0].textContent).toContain("This person is no longer available");
		expect(rows[1].textContent).toContain("This person is no longer available");
		expect(save?.getAttribute("aria-disabled")).toBe("true");
		expect(include?.getAttribute("aria-disabled")).toBe("true");
		const descriptionIds =
			rows[0].querySelector("select")?.getAttribute("aria-describedby")?.split(" ") ?? [];
		expect(
			descriptionIds.some((id) =>
				document.getElementById(id)?.textContent?.includes("This person is no longer available"),
			),
		).toBe(true);
		act(() => {
			save?.click();
			include?.click();
		});
		expect(saveAssignment).not.toHaveBeenCalled();
		expect(saveDecision).not.toHaveBeenCalled();
	});

	it("shows suggestions without treating them as reviewed assignments", async () => {
		const loadDetail = vi
			.fn()
			.mockResolvedValue(
				detail({ devices: [device()], identityChoices: identities, unresolvedDeviceCount: 1 }),
			);
		setup({ loadDetail });

		const select = await vi.waitFor(() => {
			const match = document.querySelector<HTMLSelectElement>(".legacy-team-device-select");
			if (!match) throw new Error("identity select missing");
			return match;
		});
		expect(select.value).toBe("");
		expect(document.body.textContent).toContain("Suggested person: Alex");
		expect(button("Include").getAttribute("aria-disabled")).toBe("true");
	});

	it("persists exclude once while controls remain focusable and busy-guarded", async () => {
		const pendingDecision = deferred<LegacyTeamSetupDetailResponseV1>();
		const initialDevice = device();
		const excludedDevice = device({ decision: "excluded", suggestedIdentityRef: null });
		const loadDetail = vi
			.fn()
			.mockResolvedValue(
				detail({ devices: [initialDevice], identityChoices: identities, unresolvedDeviceCount: 1 }),
			);
		const saveDecision = vi.fn().mockReturnValue(pendingDecision.promise);
		setup({ loadDetail, saveDecision });
		await vi.waitFor(() => expect(document.body.textContent).toContain("Work laptop"));

		const exclude = button("Exclude");
		exclude.focus();
		act(() => {
			exclude.click();
			exclude.click();
		});
		expect(saveDecision).toHaveBeenCalledTimes(1);
		expect(saveDecision).toHaveBeenCalledWith("opaque-candidate", "device-ref-one", {
			attemptId: "opaque-attempt",
			decision: "excluded",
		});
		expect(exclude.disabled).toBe(false);
		expect(exclude.getAttribute("aria-disabled")).toBe("true");
		expect(document.activeElement).toBe(exclude);
		act(() => dialogControls.onOpenChange?.(false));
		expect(document.getElementById("legacyTeamSetupDialog")).not.toBeNull();
		expect(document.body.textContent).toContain(
			"Team setup will stay open while this change saves",
		);
		act(() => {
			openLegacyTeamSetup("another-candidate");
		});
		expect(document.body.textContent).toContain(
			"Wait for the current Team setup change to finish before opening another Team",
		);
		expect(loadDetail).toHaveBeenCalledTimes(1);

		pendingDecision.resolve(
			detail({
				devices: [excludedDevice],
				identityChoices: identities,
				unresolvedProjectCount: 1,
			}),
		);
		await vi.waitFor(() => {
			expect(document.body.textContent).toContain("Review Projects");
		});
		expect(document.activeElement?.id).toBe("legacy-team-setup-step-projects");
		expect(document.querySelector('[role="alert"]')).toBeNull();
		expect(loadDetail).toHaveBeenCalledTimes(1);
	});

	it("keeps a saved assignment resumable when include fails, then resumes only the decision", async () => {
		const initialDevice = device({
			existingIdentityRef: "identity-ref-alex",
			suggestedIdentityRef: null,
			verifiedEvidenceKind: "active_assignment",
			expectation: {
				kind: "existing",
				assignmentVersion: 4,
				identityRef: "identity-ref-alex",
			},
		});
		const assignedDevice = device({
			...initialDevice,
			targetIdentityRef: "identity-ref-sam",
		});
		const includedDevice = device({
			...assignedDevice,
			decision: "included",
		});
		const assignedDetail = detail({
			attemptId: "attempt-after-assignment",
			devices: [assignedDevice],
			identityChoices: identities,
			unresolvedDeviceCount: 1,
		});
		const loadDetail = vi
			.fn()
			.mockResolvedValueOnce(
				detail({
					attemptId: "attempt-before-assignment",
					devices: [initialDevice],
					identityChoices: identities,
					unresolvedDeviceCount: 1,
				}),
			)
			.mockResolvedValueOnce(assignedDetail);
		const saveAssignment = vi.fn().mockResolvedValue(assignedDetail);
		const saveDecision = vi
			.fn()
			.mockRejectedValueOnce(new Error("private decision failure"))
			.mockResolvedValueOnce(
				detail({
					devices: [includedDevice],
					identityChoices: identities,
					unresolvedProjectCount: 1,
				}),
			);
		setup({ loadDetail, saveAssignment, saveDecision });
		await vi.waitFor(() => expect(document.body.textContent).toContain("Work laptop"));

		const select = document.querySelector<HTMLSelectElement>(".legacy-team-device-select");
		if (!select) throw new Error("identity select missing");
		select.value = "identity-ref-sam";
		act(() => {
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		act(() => button("Save assignment").click());
		await vi.waitFor(() => {
			expect(loadDetail).toHaveBeenCalledTimes(1);
			expect(button("Include").getAttribute("aria-disabled")).toBeNull();
			expect(document.querySelector<HTMLSelectElement>(".legacy-team-device-select")?.value).toBe(
				"identity-ref-sam",
			);
		});
		act(() => button("Include").click());
		await vi.waitFor(() => {
			expect(document.querySelector('[role="alert"]')?.textContent).toContain("could not be saved");
		});
		expect(
			document.getElementById("legacy-team-setup-item-error-device-device-ref-one"),
		).not.toBeNull();
		expect(button("Include").getAttribute("aria-describedby")).toContain(
			"legacy-team-setup-item-error-device-device-ref-one",
		);
		expect(document.body.textContent).not.toContain("private decision failure");
		expect(saveAssignment).toHaveBeenCalledWith("opaque-candidate", "device-ref-one", {
			attemptId: "attempt-before-assignment",
			targetIdentityRef: "identity-ref-sam",
			expectation: {
				kind: "existing",
				assignmentVersion: 4,
				identityRef: "identity-ref-alex",
			},
		});
		expect(saveDecision).toHaveBeenLastCalledWith("opaque-candidate", "device-ref-one", {
			attemptId: "attempt-after-assignment",
			decision: "included",
			expectedTargetIdentityRef: "identity-ref-sam",
		});
		expect(document.querySelector<HTMLSelectElement>(".legacy-team-device-select")?.value).toBe(
			"identity-ref-sam",
		);

		act(() => document.getElementById("legacy-team-setup-item-retry")?.click());
		await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).toBeNull());
		act(() => button("Include").click());
		await vi.waitFor(() => expect(document.body.textContent).toContain("Review Projects"));
		expect(saveAssignment).toHaveBeenCalledTimes(1);
		expect(saveDecision).toHaveBeenCalledTimes(2);
		expect(loadDetail).toHaveBeenCalledTimes(2);
	});

	it("persists remove for inactive devices and applies authoritative detail without reloading", async () => {
		const initialDevice = device({ enabled: false, suggestedIdentityRef: null });
		const removedDevice = device({
			enabled: false,
			suggestedIdentityRef: null,
			decision: "removed",
		});
		const loadDetail = vi
			.fn()
			.mockResolvedValue(detail({ devices: [initialDevice], unresolvedDeviceCount: 1 }));
		const saveDecision = vi
			.fn()
			.mockResolvedValue(detail({ devices: [removedDevice], unresolvedProjectCount: 1 }));
		const saveAssignment = vi.fn();
		setup({ loadDetail, saveAssignment, saveDecision });
		await vi.waitFor(() => expect(document.body.textContent).toContain("Device no longer active"));
		const inactiveSelect = document.querySelector<HTMLSelectElement>(".legacy-team-device-select");
		expect(inactiveSelect?.disabled).toBe(true);
		expect(
			(inactiveSelect?.getAttribute("aria-describedby") ?? "")
				.split(" ")
				.map((id) => document.getElementById(id)?.textContent)
				.join(" "),
		).toContain("Inactive devices can only be removed");
		expect(button("Save assignment").getAttribute("aria-disabled")).toBe("true");
		act(() => button("Save assignment").click());
		expect(saveAssignment).not.toHaveBeenCalled();

		act(() => button("Remove").click());
		await vi.waitFor(() => expect(document.body.textContent).toContain("Review Projects"));
		expect(saveDecision).toHaveBeenCalledWith("opaque-candidate", "device-ref-one", {
			attemptId: "opaque-attempt",
			decision: "removed",
		});
		expect(loadDetail).toHaveBeenCalledTimes(1);
	});

	it("clears a persisted decision with the current attempt and applies detail without reloading", async () => {
		const excludedDevice = device({ decision: "excluded", suggestedIdentityRef: null });
		const loadDetail = vi
			.fn()
			.mockResolvedValue(detail({ devices: [excludedDevice], unresolvedDeviceCount: 0 }));
		const clearDecision = vi
			.fn()
			.mockResolvedValue(
				detail({ devices: [device()], identityChoices: identities, unresolvedDeviceCount: 1 }),
			);
		setup({ clearDecision, loadDetail });
		await vi.waitFor(() => expect(document.body.textContent).toContain("Review and finish"));
		act(() => button("Devices").click());
		expect(document.body.textContent).toContain("Clear decision");

		act(() => button("Clear decision").click());
		await vi.waitFor(() => expect(document.body.textContent).toContain("Needs a decision"));
		expect(clearDecision).toHaveBeenCalledWith("opaque-candidate", "device-ref-one", {
			attemptId: "opaque-attempt",
		});
		expect(loadDetail).toHaveBeenCalledTimes(1);
	});

	it("reloads authoritative detail after a stale mutation and blocks more changes safely", async () => {
		const initialDevice = device();
		const refreshedDevice = device({
			existingIdentityRef: "identity-ref-sam",
			suggestedIdentityRef: null,
			expectation: {
				kind: "existing",
				assignmentVersion: 9,
				identityRef: "identity-ref-sam",
			},
		});
		const loadDetail = vi
			.fn()
			.mockResolvedValueOnce(
				detail({ devices: [initialDevice], identityChoices: identities, unresolvedDeviceCount: 1 }),
			)
			.mockResolvedValueOnce(
				detail({
					attemptId: "fresh-attempt",
					devices: [refreshedDevice],
					identityChoices: identities,
					unresolvedDeviceCount: 1,
				}),
			);
		const refreshCandidate = vi.fn().mockResolvedValue(
			detail({
				attemptId: "refreshed-attempt",
				devices: [refreshedDevice],
				identityChoices: identities,
				unresolvedDeviceCount: 1,
			}),
		);
		const saveDecision = vi
			.fn()
			.mockRejectedValue(new LegacyTeamSetupApiError(409, "team_setup_assignment_changed"));
		setup({ loadDetail, refreshCandidate, saveDecision });
		await vi.waitFor(() => expect(document.body.textContent).toContain("Work laptop"));

		act(() => button("Exclude").click());
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain("changed since it was last reviewed"),
		);
		expect(document.querySelector('[role="alert"]')?.textContent).toContain(
			"changed since it was last reviewed",
		);
		expect(loadDetail).toHaveBeenCalledTimes(2);
		expect(document.body.textContent).not.toContain("Current assignment: Sam");

		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).toBeNull());
		expect(refreshCandidate).toHaveBeenCalledWith("opaque-candidate");
		expect(loadDetail).toHaveBeenCalledTimes(2);
	});

	it("uses an unavailable mutation view to block edits until authoritative refresh", async () => {
		const initialDevice = device();
		const loadDetail = vi
			.fn()
			.mockResolvedValue(
				detail({ devices: [initialDevice], identityChoices: identities, unresolvedDeviceCount: 1 }),
			);
		const refreshCandidate = vi
			.fn()
			.mockResolvedValue(
				detail({ devices: [initialDevice], identityChoices: identities, unresolvedDeviceCount: 1 }),
			);
		setup({
			loadDetail,
			refreshCandidate,
			saveDecision: vi.fn().mockResolvedValue(
				detail({
					draftState: "stale",
					devices: [initialDevice],
					identityChoices: identities,
					unresolvedDeviceCount: 1,
				}),
			),
		});
		await vi.waitFor(() => expect(document.body.textContent).toContain("Work laptop"));

		act(() => button("Exclude").click());
		await vi.waitFor(() =>
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(
				"changed since it was last reviewed",
			),
		);
		act(() => document.getElementById("legacy-team-setup-retry")?.click());

		await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).toBeNull());
		expect(refreshCandidate).toHaveBeenCalledWith("opaque-candidate");
		expect(loadDetail).toHaveBeenCalledTimes(1);
	});

	it("shows deterministic Project mappings as read-only server evidence", async () => {
		const deterministic = project({
			canonicalProjectRef: "opaque-canonical-project",
			mappingChoices: [],
			resolution: "deterministic",
			resolvedProjectRef: "opaque-resolved-project",
		});
		const unresolved = project({ projectRef: "project-ref-two", displayName: "Needs mapping" });
		const loadDetail = vi.fn().mockResolvedValue(
			detail({
				projects: [deterministic, unresolved],
				unresolvedProjectCount: 1,
			}),
		);
		setup({ loadDetail });

		const projectsStep = await vi.waitFor(() => {
			const match = document.querySelector<HTMLElement>(
				'[aria-labelledby="legacy-team-setup-step-projects"]',
			);
			if (!match) throw new Error("Projects step missing");
			return match;
		});

		expect(document.body.textContent).toContain("Mapped automatically");
		expect(document.body.textContent).toContain("Legacy Project");
		expect(document.body.textContent).not.toContain("opaque-canonical-project");
		expect(document.querySelectorAll(".legacy-team-project-select")).toHaveLength(1);
		expect(projectsStep.textContent).toContain("1 of 2 Team Projects need attention.");
		expect(projectsStep.textContent).toContain(
			"Review the automatic mappings below before continuing.",
		);
		expect(projectsStep.textContent).not.toMatch(/confirm the automatic/i);
		expect(projectsStep.textContent).not.toContain("1 of 0 Team Projects");
		expect(projectsStep.textContent).not.toMatch(
			/choose (?:or|and) exclude automatically mapped Projects/i,
		);
		expect(projectsStep.querySelectorAll(".legacy-team-project-select")).toHaveLength(1);
	});

	it("stacks all Project rows with legends outside their inner grid content", async () => {
		const projects = Array.from({ length: 12 }, (_, index) =>
			project({
				projectRef: `project-ref-${index + 1}`,
				displayName: `Project ${index + 1} with a very long display name that must wrap inside the dialog`,
			}),
		);
		setup({
			loadDetail: vi.fn().mockResolvedValue(
				detail({
					projects,
					unresolvedProjectCount: projects.length,
				}),
			),
		});

		const rows = await vi.waitFor(() => {
			const matches = [
				...document.querySelectorAll<HTMLFieldSetElement>(".legacy-team-project-row"),
			];
			if (matches.length !== projects.length) throw new Error("Project rows missing");
			return matches;
		});

		expect(rows).toHaveLength(12);
		for (const [index, row] of rows.entries()) {
			expect(row.children[0]?.tagName).toBe("LEGEND");
			expect(row.children[0]?.textContent).toContain(`Project ${index + 1}`);
			expect(row.children[1]?.classList.contains("legacy-team-project-row-content")).toBe(true);
		}
	});

	it("persists one explicit Project mapping and applies the authoritative response", async () => {
		const initialProject = project();
		const mappedProject = project({
			resolution: "explicit",
			resolvedProjectRef: "resolved-project-beta",
		});
		const loadDetail = vi
			.fn()
			.mockResolvedValue(detail({ projects: [initialProject], unresolvedProjectCount: 1 }));
		const saveProjectMapping = vi.fn().mockResolvedValue(detail({ projects: [mappedProject] }));
		setup({ loadDetail, saveProjectMapping });

		const select = await vi.waitFor(() => {
			const match = document.querySelector<HTMLSelectElement>(".legacy-team-project-select");
			if (!match) throw new Error("Project mapping select missing");
			return match;
		});
		expect([...select.options].map((option) => option.textContent)).toEqual([
			"Choose a Project",
			"Project Alpha",
			"Project Beta",
		]);
		select.value = "project-choice-2";
		act(() => {
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(saveProjectMapping).not.toHaveBeenCalled();
		act(() => {
			button("Save mapping").click();
			button("Save mapping").click();
		});

		expect(saveProjectMapping).toHaveBeenCalledTimes(1);
		expect(saveProjectMapping).toHaveBeenCalledWith("opaque-candidate", "project-ref-one", {
			attemptId: "opaque-attempt",
			resolvedProjectRef: "resolved-project-beta",
		});
		await vi.waitFor(() => expect(document.body.textContent).toContain("Review and finish"));
		expect(document.activeElement?.id).toBe("legacy-team-setup-step-review");
		expect(document.querySelector('[role="alert"]')).toBeNull();
		expect(loadDetail).toHaveBeenCalledTimes(1);
	});

	it("gives reversed same-label mapping choices stable private labels and saves the exact choice", async () => {
		const privatePath = "/private/worktrees/codemem";
		const privateRemote = "ssh://git@private.example.test/codemem.git";
		const mappingChoices = [
			{ resolvedProjectRef: privateRemote, displayName: "codemem" },
			{ resolvedProjectRef: privatePath, displayName: "codemem" },
		];
		const initialProject = project({ mappingChoices });
		const mappedProject = project({
			mappingChoices,
			resolution: "explicit",
			resolvedProjectRef: privatePath,
		});
		const loadDetail = vi
			.fn()
			.mockResolvedValue(detail({ projects: [initialProject], unresolvedProjectCount: 1 }));
		const saveProjectMapping = vi.fn().mockResolvedValue(detail({ projects: [mappedProject] }));
		setup({ loadDetail, saveProjectMapping });

		const select = await vi.waitFor(() => {
			const match = document.querySelector<HTMLSelectElement>(".legacy-team-project-select");
			if (!match) throw new Error("Project mapping select missing");
			return match;
		});
		expect([...select.options].map((option) => option.textContent)).toEqual([
			"Choose a Project",
			"codemem — duplicate name 2 of 2",
			"codemem — duplicate name 1 of 2",
		]);
		expect([...select.options].map((option) => option.value)).toEqual([
			"",
			"project-choice-2",
			"project-choice-1",
		]);
		expect(document.body.outerHTML).not.toContain(privatePath);
		expect(document.body.outerHTML).not.toContain(privateRemote);

		select.value = "project-choice-1";
		act(() => {
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		act(() => button("Save mapping").click());

		expect(saveProjectMapping).toHaveBeenCalledWith("opaque-candidate", "project-ref-one", {
			attemptId: "opaque-attempt",
			resolvedProjectRef: privatePath,
		});
		await vi.waitFor(() => expect(document.body.textContent).toContain("Review and finish"));
		expect(document.body.outerHTML).not.toContain(privatePath);
		expect(document.body.outerHTML).not.toContain(privateRemote);
	});

	it("reloads stale Project mapping evidence and refreshes on retry", async () => {
		const initialProject = project();
		const refreshedProject = project({
			mappingChoices: [
				{ resolvedProjectRef: "resolved-project-gamma", displayName: "Project Gamma" },
			],
		});
		const loadDetail = vi
			.fn()
			.mockResolvedValueOnce(detail({ projects: [initialProject], unresolvedProjectCount: 1 }))
			.mockResolvedValueOnce(
				detail({
					attemptId: "fresh-attempt",
					projects: [refreshedProject],
					unresolvedProjectCount: 1,
				}),
			)
			.mockResolvedValue(
				detail({
					attemptId: "fresh-attempt",
					projects: [refreshedProject],
					unresolvedProjectCount: 1,
				}),
			);
		const saveProjectMapping = vi
			.fn()
			.mockRejectedValue(new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale"));
		const refreshCandidate = vi.fn().mockResolvedValue(
			detail({
				attemptId: "fresh-attempt",
				projects: [refreshedProject],
				unresolvedProjectCount: 1,
			}),
		);
		setup({ loadDetail, refreshCandidate, saveProjectMapping });

		const select = await vi.waitFor(() => {
			const match = document.querySelector<HTMLSelectElement>(".legacy-team-project-select");
			if (!match) throw new Error("Project mapping select missing");
			return match;
		});
		select.value = "project-choice-1";
		act(() => {
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		act(() => button("Save mapping").click());

		await vi.waitFor(() => {
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(
				"changed since it was last reviewed",
			);
			expect(document.body.textContent).toContain("Current setup details are unavailable");
		});
		expect(document.body.textContent).not.toContain("team_setup_confirmation_stale");
		expect(loadDetail).toHaveBeenCalledTimes(2);
		expect(document.querySelector(".legacy-team-project-select")).toBeNull();

		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).toBeNull());
		expect(document.body.textContent).toContain("Project Gamma");
		expect(document.querySelector<HTMLSelectElement>(".legacy-team-project-select")?.value).toBe(
			"",
		);
		expect(button("Save mapping").getAttribute("aria-disabled")).toBe("true");
		expect(loadDetail).toHaveBeenCalledTimes(2);
		expect(refreshCandidate).toHaveBeenCalledTimes(1);
	});

	it("renders every server access-delta entry with human labels and no opaque refs", async () => {
		const reviewedDevice = device({
			decision: "included",
			existingIdentityRef: "identity-ref-alex",
			targetIdentityRef: "identity-ref-alex",
		});
		const reviewedProject = project({
			canonicalProjectRef: "canonical-project-ref",
			resolution: "explicit",
			resolvedProjectRef: "resolved-project-beta",
		});
		const loadDetail = vi.fn().mockResolvedValue(
			detail({
				canFinish: true,
				devices: [reviewedDevice],
				identityChoices: identities,
				projects: [reviewedProject],
				accessDelta: {
					teamChanges: [
						{
							teamRef: "opaque-team-ref",
							teamDisplayName: "Example Team",
							change: "update",
							fromDeviceEligibilityMode: "person_all_devices",
							toDeviceEligibilityMode: "reviewed_allowlist",
						},
					],
					membershipChanges: [
						{
							teamRef: "opaque-team-ref",
							teamDisplayName: "Example Team",
							identityRef: "identity-ref-alex",
							identityDisplayName: "Alex",
							change: "add",
						},
					],
					projectChanges: [
						{
							projectRef: "project-ref-one",
							projectDisplayName: "Legacy Project",
							fromCanonicalProjectRef: "canonical-project-old",
							fromResolvedProjectRef: "resolved-project-old",
							fromResolvedProjectDisplayName: "Previous Project",
							toCanonicalProjectRef: "canonical-project-ref",
							toResolvedProjectRef: "resolved-project-beta",
							toResolvedProjectDisplayName: "Project Beta",
							change: "update",
						},
					],
					recipientChanges: [
						{
							canonicalProjectRef: "canonical-project-ref",
							canonicalProjectDisplayName: "Legacy Project",
							canonicalProjectKind: "project",
							recipientKind: "team",
							recipientRef: "opaque-team-ref",
							recipientDisplayName: "Example Team",
							change: "add",
						},
					],
					deviceAccessChanges: [
						{
							canonicalProjectRef: "canonical-project-ref",
							canonicalProjectDisplayName: "Legacy Project",
							canonicalProjectKind: "project",
							deviceRef: "device-ref-one",
							deviceDisplayName: "Work laptop",
							change: "add",
						},
						{
							canonicalProjectRef: "external-canonical-project-ref",
							canonicalProjectDisplayName: "External Project",
							canonicalProjectKind: "project",
							deviceRef: "external-device-ref",
							deviceDisplayName: "External laptop",
							change: "remove",
						},
					],
				},
			}),
		);
		setup({ loadDetail });

		await vi.waitFor(() => expect(document.body.textContent).toContain("Review Projects"));
		act(() => button("Review").click());
		expect(document.body.textContent).toContain("Review every");
		const text = document.body.textContent ?? "";
		expect(text).toContain(
			"Update Example Team: change device access from all devices assigned to each person to the reviewed device list.",
		);
		expect(text).toContain("Add Alex to Example Team.");
		expect(text).toContain("Update Legacy Project: Previous Project to Project Beta.");
		expect(text).toContain("Add Example Team as a recipient for Legacy Project.");
		expect(text).toContain("Add Work laptop access to Legacy Project.");
		expect(text).toContain("Remove External laptop access from External Project.");
		expect(text).toContain("6 exact access changes to review.");
		expect(text).not.toContain("opaque-team-ref");
		expect(text).not.toContain("resolved-project-old");
		expect(document.querySelectorAll(".legacy-team-setup-exact-list li")).toHaveLength(6);
		expect(document.querySelectorAll(".legacy-team-setup-delta details")).toHaveLength(0);
	});

	it("disambiguates changed Projects against the full reviewed Project set", async () => {
		const projects = [
			project({
				projectRef: "project-ref-a",
				displayName: "Shared name",
				resolution: "deterministic",
				mappingChoices: [],
			}),
			project({
				projectRef: "project-ref-b",
				displayName: "Shared name",
				resolution: "deterministic",
				mappingChoices: [],
			}),
		];
		setup({
			loadDetail: vi.fn().mockResolvedValue(
				detail({
					canFinish: true,
					projects,
					accessDelta: {
						teamChanges: [],
						membershipChanges: [],
						projectChanges: [
							{
								projectRef: "project-ref-b",
								projectDisplayName: "Shared name",
								fromCanonicalProjectRef: null,
								fromResolvedProjectRef: null,
								fromResolvedProjectDisplayName: null,
								toCanonicalProjectRef: "canonical-project-b",
								toResolvedProjectRef: "resolved-project-b",
								toResolvedProjectDisplayName: "Project B",
								change: "add",
							},
						],
						recipientChanges: [],
						deviceAccessChanges: [],
					},
				}),
			),
		});

		await vi.waitFor(() => expect(document.body.textContent).toContain("Review Projects"));
		act(() => button("Review").click());
		const changedProjectText = [
			...document.querySelectorAll<HTMLLIElement>(".legacy-team-setup-exact-list li"),
		].find((item) => item.textContent?.startsWith("Add Shared name —"))?.textContent;
		expect(changedProjectText).toContain("2 of 2: no Project to Project B.");
	});

	it("presents one canonical destination once when multiple sources map to it", async () => {
		const projects = [
			project({
				projectRef: "project-ref-a",
				displayName: "Source A",
				resolution: "deterministic",
				canonicalProjectRef: "canonical-project-shared",
				resolvedProjectRef: "resolved-project-a",
				mappingChoices: [],
			}),
			project({
				projectRef: "project-ref-b",
				displayName: "Source B",
				resolution: "deterministic",
				canonicalProjectRef: "canonical-project-shared",
				resolvedProjectRef: "resolved-project-b",
				mappingChoices: [],
			}),
		];
		setup({
			loadDetail: vi.fn().mockResolvedValue(
				detail({
					canFinish: true,
					projects,
					accessDelta: {
						teamChanges: [],
						membershipChanges: [],
						projectChanges: projects.map((entry) => ({
							projectRef: entry.projectRef,
							projectDisplayName: entry.displayName,
							fromCanonicalProjectRef: null,
							fromResolvedProjectRef: null,
							fromResolvedProjectDisplayName: null,
							toCanonicalProjectRef: entry.canonicalProjectRef,
							toResolvedProjectRef: entry.resolvedProjectRef,
							toResolvedProjectDisplayName: "Shared destination",
							change: "add" as const,
						})),
						recipientChanges: [],
						deviceAccessChanges: [],
					},
				}),
			),
		});

		await vi.waitFor(() => expect(document.body.textContent).toContain("Review Projects"));
		act(() => button("Review").click());
		expect(document.body.textContent).toContain("Add Source A: no Project to Shared destination.");
		expect(document.body.textContent).toContain("Add Source B: no Project to Shared destination.");
		expect(document.body.textContent).not.toContain("Shared destination — duplicate name");
	});

	it("presents one prior canonical destination once when multiple sources leave it", async () => {
		const projects = [
			project({ projectRef: "project-ref-a", displayName: "Source A" }),
			project({ projectRef: "project-ref-b", displayName: "Source B" }),
		];
		setup({
			loadDetail: vi.fn().mockResolvedValue(
				detail({
					canFinish: true,
					projects,
					accessDelta: {
						teamChanges: [],
						membershipChanges: [],
						projectChanges: projects.map((entry, index) => ({
							projectRef: entry.projectRef,
							projectDisplayName: entry.displayName,
							fromCanonicalProjectRef: "canonical-project-shared",
							fromResolvedProjectRef: `resolved-project-old-${index}`,
							fromResolvedProjectDisplayName: "Shared destination",
							toCanonicalProjectRef: `canonical-project-new-${index}`,
							toResolvedProjectRef: `resolved-project-new-${index}`,
							toResolvedProjectDisplayName: `New destination ${index + 1}`,
							change: "update" as const,
						})),
						recipientChanges: [],
						deviceAccessChanges: [],
					},
				}),
			),
		});

		await vi.waitFor(() => expect(document.body.textContent).toContain("Review Projects"));
		act(() => button("Review").click());
		expect(document.body.textContent).toContain(
			"Update Source A: Shared destination to New destination 1.",
		);
		expect(document.body.textContent).toContain(
			"Update Source B: Shared destination to New destination 2.",
		);
		expect(document.body.textContent).not.toContain("Shared destination — Project");
	});

	it("disambiguates changed canonical Projects against unchanged reviewed Projects", async () => {
		const projects = [
			project({
				projectRef: "project-ref-a",
				displayName: "Shared name",
				canonicalProjectRef: "canonical-project-a",
			}),
			project({
				projectRef: "project-ref-b",
				displayName: "Shared name",
				canonicalProjectRef: "canonical-project-b",
			}),
		];
		setup({
			loadDetail: vi.fn().mockResolvedValue(
				detail({
					canFinish: true,
					projects,
					accessDelta: {
						teamChanges: [],
						membershipChanges: [],
						projectChanges: [],
						recipientChanges: [
							{
								canonicalProjectRef: "canonical-project-a",
								canonicalProjectDisplayName: "Shared name",
								canonicalProjectKind: "project",
								recipientKind: "team",
								recipientRef: "team-ref",
								recipientDisplayName: "Example Team",
								change: "add",
							},
						],
						deviceAccessChanges: [],
					},
				}),
			),
		});

		await vi.waitFor(() => expect(document.body.textContent).toContain("Review Projects"));
		act(() => button("Review").click());
		expect(document.body.textContent).toContain(
			"Add Example Team as a recipient for Shared name — duplicate name 1 of 2.",
		);
	});

	it("summarizes a 63 Project by 6 device migration while preserving all 509 exact rows", async () => {
		const devices = Array.from({ length: 6 }, (_, index) =>
			device({
				deviceRef: `internal-device-ref-${index + 1}`,
				displayName: index < 2 ? "Work laptop" : `Device ${index + 1}`,
				decision: "included",
				existingIdentityRef: `internal-identity-ref-${index + 1}`,
				suggestedIdentityRef: null,
				targetIdentityRef: `internal-identity-ref-${index + 1}`,
			}),
		);
		const projects = Array.from({ length: 63 }, (_, index) => {
			const displayName = index < 34 ? "atlas" : `Project ${index + 1}`;
			return project({
				projectRef: `internal-project-ref-${index + 1}`,
				displayName,
				resolution: "deterministic",
				canonicalProjectRef: `internal-canonical-ref-${index + 1}`,
				resolvedProjectRef: `internal-resolved-ref-${index + 1}`,
				mappingChoices: [],
			});
		});
		const accessDelta: LegacyTeamSetupAccessDeltaV1 = {
			teamChanges: [
				{
					teamRef: "internal-team-ref",
					teamDisplayName: "Example Team",
					change: "update",
					fromDeviceEligibilityMode: "person_all_devices",
					toDeviceEligibilityMode: "reviewed_allowlist",
				},
			],
			membershipChanges: Array.from({ length: 4 }, (_, index) => ({
				teamRef: "internal-team-ref",
				teamDisplayName: "Example Team",
				identityRef: `internal-member-ref-${index + 1}`,
				identityDisplayName: `Person ${index + 1}`,
				change: "add" as const,
			})),
			projectChanges: projects.map((entry) => ({
				projectRef: entry.projectRef,
				projectDisplayName: entry.displayName,
				fromCanonicalProjectRef: null,
				fromResolvedProjectRef: null,
				fromResolvedProjectDisplayName: null,
				toCanonicalProjectRef: entry.canonicalProjectRef,
				toResolvedProjectRef: entry.resolvedProjectRef,
				toResolvedProjectDisplayName: entry.displayName,
				change: "add" as const,
			})),
			recipientChanges: projects.map((entry) => ({
				canonicalProjectRef: entry.canonicalProjectRef ?? "",
				canonicalProjectDisplayName: entry.displayName,
				canonicalProjectKind: "project" as const,
				recipientKind: "team" as const,
				recipientRef: "internal-team-ref",
				recipientDisplayName: "Example Team",
				change: "add" as const,
			})),
			deviceAccessChanges: projects.flatMap((entry) =>
				devices.map((entryDevice) => ({
					canonicalProjectRef: entry.canonicalProjectRef ?? "",
					canonicalProjectDisplayName: entry.displayName,
					canonicalProjectKind: "project" as const,
					deviceRef: entryDevice.deviceRef,
					deviceDisplayName: entryDevice.displayName,
					change: "add" as const,
				})),
			),
		};
		setup({
			loadDetail: vi.fn().mockResolvedValue(
				detail({
					canFinish: true,
					devices,
					projects,
					accessDelta,
				}),
			),
		});

		await vi.waitFor(() => expect(document.body.textContent).toContain("Review Projects"));
		expect(document.body.textContent).toContain("atlas — duplicate name 1 of 34");
		expect(document.body.textContent).toContain("atlas — duplicate name 34 of 34");
		act(() => button("Review").click());
		const review = document.querySelector<HTMLElement>(
			'[aria-labelledby="legacy-team-setup-step-review"]',
		);
		if (!review) throw new Error("Review step missing");
		const section = (title: string) => {
			const heading = [...review.querySelectorAll("h4")].find(
				(candidate) => candidate.textContent === title,
			);
			if (!(heading?.parentElement instanceof HTMLElement)) {
				throw new Error(`${title} section missing`);
			}
			return heading.parentElement;
		};

		expect(review.textContent).toContain("509 exact access changes");
		expect(review.textContent).toContain("1 Team policy change");
		expect(review.textContent).toContain("4 membership changes");
		expect(review.textContent).toContain("63 Project changes");
		expect(review.textContent).toContain("63 recipient changes");
		expect(review.textContent).toContain("63 Projects included");
		expect(review.textContent).toContain("6 included devices");
		expect(review.textContent).toContain("378 device-access changes");
		expect(section("Projects").textContent).toContain(
			"atlas — 34 reviewed Projects, 34 Project changes",
		);
		expect(section("Recipients").textContent).toContain(
			"atlas — 34 canonical Projects, 34 recipient changes",
		);
		expect(section("Device access").textContent).toContain(
			"atlas — 34 canonical Projects, 204 device-access changes",
		);
		expect(review.textContent).not.toContain("internal-");

		const expectedExactRows = new Map([
			["Team policy", 1],
			["Memberships", 4],
			["Projects", 63],
			["Recipients", 63],
			["Device access", 378],
		]);
		for (const [title, expectedCount] of expectedExactRows) {
			expect(section(title).querySelectorAll(".legacy-team-setup-exact-list > li")).toHaveLength(
				expectedCount,
			);
		}
		expect(review.querySelectorAll(".legacy-team-setup-exact-list > li")).toHaveLength(509);
		expect(
			[...review.querySelectorAll("details > summary")].map((summary) => summary.textContent),
		).toEqual([
			"Show all 63 exact Project changes",
			"Show all 63 exact recipient changes",
			"Show all 378 exact device-access changes",
		]);
		expect(review.querySelectorAll("details")).toHaveLength(3);
		expect([...review.querySelectorAll("details")].every((details) => !details.open)).toBe(true);
		expect(
			[...section("Projects").querySelectorAll(".legacy-team-setup-exact-list > li")].filter(
				(row) => row.textContent?.startsWith("Add atlas — duplicate name "),
			),
		).toHaveLength(34);
		expect(
			[...section("Device access").querySelectorAll(".legacy-team-setup-exact-list > li")].filter(
				(row) => row.textContent?.startsWith("Add Work laptop access to atlas — duplicate name "),
			),
		).toHaveLength(68);
	});

	it("explains legacy default-sharing cleanup as a net effect rather than an unknown Project", async () => {
		const devices = ["Dustin Airbnb", "Sarvar"].map((displayName, index) =>
			device({
				deviceRef: `cleanup-device-${index + 1}`,
				displayName,
				decision: "included",
				targetIdentityRef: `cleanup-identity-${index + 1}`,
			}),
		);
		const projects = [project(), project({ projectRef: "project-ref-two", displayName: "atlas" })];
		setup({
			loadDetail: vi.fn().mockResolvedValue(
				detail({
					canFinish: true,
					devices,
					projects,
					accessDelta: {
						teamChanges: [],
						membershipChanges: [],
						projectChanges: [],
						recipientChanges: [
							{
								canonicalProjectRef: "legacy-default-ref",
								canonicalProjectDisplayName: "Legacy default sharing",
								canonicalProjectKind: "legacy_default_sharing",
								recipientKind: "team",
								recipientRef: "team-ref",
								recipientDisplayName: "SRE",
								change: "remove",
							},
						],
						deviceAccessChanges: devices.map((entry) => ({
							canonicalProjectRef: "legacy-default-ref",
							canonicalProjectDisplayName: "Legacy default sharing",
							canonicalProjectKind: "legacy_default_sharing" as const,
							deviceRef: entry.deviceRef,
							deviceDisplayName: entry.displayName,
							change: "remove" as const,
						})),
					},
				}),
			),
		});

		await vi.waitFor(() => expect(document.body.textContent).toContain("Review Projects"));
		act(() => button("Review").click());
		const text = document.body.textContent ?? "";

		expectRemovalOnlyReview(text);
		expect(text).not.toContain("Project with this name");
		expect(text).not.toContain("Project outside this setup");
	});

	it("distinguishes the legacy default scope from a Project with the same name", async () => {
		const changes = Array.from({ length: 11 }, (_, index) => ({
			deviceRef: `device-ref-${index}`,
			deviceDisplayName: `Device ${index + 1}`,
			change: "remove" as const,
		}));
		setup({
			loadDetail: vi.fn().mockResolvedValue(
				detail({
					canFinish: true,
					projects: [
						project({
							canonicalProjectRef: "canonical-project-ref",
							displayName: "Legacy default sharing",
						}),
					],
					accessDelta: {
						teamChanges: [],
						membershipChanges: [],
						projectChanges: [],
						recipientChanges: [],
						deviceAccessChanges: [
							...changes.map((change) => ({
								...change,
								canonicalProjectRef: "canonical-project-ref",
								canonicalProjectDisplayName: "Legacy default sharing",
								canonicalProjectKind: "project" as const,
							})),
							...changes.map((change) => ({
								...change,
								canonicalProjectRef: "legacy-default-ref",
								canonicalProjectDisplayName: "Legacy default sharing",
								canonicalProjectKind: "legacy_default_sharing" as const,
							})),
						],
					},
				}),
			),
		});

		await vi.waitFor(() => expect(document.body.textContent).toContain("Review Projects"));
		act(() => button("Review").click());

		const summaries = [...document.querySelectorAll(".legacy-team-setup-delta-summary li")].map(
			(item) => item.textContent,
		);
		expect(summaries).toContain("Legacy default sharing, 11 device-access changes");
		expect(summaries).toContain("Legacy default sharing — default scope, 11 device-access changes");
	});

	it("keeps a large exact section visible when its labels cannot be usefully grouped", async () => {
		const accessDelta: LegacyTeamSetupAccessDeltaV1 = {
			teamChanges: [],
			membershipChanges: [],
			projectChanges: Array.from({ length: 11 }, (_, index) => ({
				projectRef: `opaque-project-${index}`,
				projectDisplayName: `Project ${index + 1}`,
				fromCanonicalProjectRef: null,
				fromResolvedProjectRef: null,
				fromResolvedProjectDisplayName: null,
				toCanonicalProjectRef: `canonical-project-${index}`,
				toResolvedProjectRef: `opaque-resolved-project-${index}`,
				toResolvedProjectDisplayName: `Project ${index + 1}`,
				change: "add" as const,
			})),
			recipientChanges: [],
			deviceAccessChanges: [],
		};
		setup({
			loadDetail: vi.fn().mockResolvedValue(detail({ canFinish: true, accessDelta })),
		});
		await vi.waitFor(() => expect(document.body.textContent).toContain("11 exact access changes"));

		const heading = [...document.querySelectorAll(".legacy-team-setup-delta h4")].find(
			(candidate) => candidate.textContent === "Projects",
		);
		const projects = heading?.parentElement;
		if (!projects) throw new Error("Projects section missing");
		expect(projects.querySelector("details")).toBeNull();
		expect(projects.querySelector(".legacy-team-setup-delta-summary")).toBeNull();
		expect(projects.querySelectorAll(".legacy-team-setup-exact-list > li")).toHaveLength(11);
	});

	it("requires explicit confirmation and submits exact displayed finish evidence once", async () => {
		const pendingFinish = deferred<{
			version: 1;
			status: "completed";
			teamRef: string;
			attemptId: string;
			accessDeltaDigest: string;
			completedAt: string;
		}>();
		const finish = vi.fn().mockReturnValue(pendingFinish.promise);
		const onCompleted = vi.fn();
		const accessDelta: LegacyTeamSetupAccessDeltaV1 = {
			teamChanges: [],
			membershipChanges: [],
			projectChanges: Array.from({ length: 11 }, (_, index) => ({
				projectRef: "opaque-project-ref",
				projectDisplayName: "Legacy Project",
				fromCanonicalProjectRef: null,
				fromResolvedProjectRef: null,
				fromResolvedProjectDisplayName: null,
				toCanonicalProjectRef: "canonical-project-ref",
				toResolvedProjectRef: "opaque-resolved-project-ref",
				toResolvedProjectDisplayName: "Canonical Project",
				change: index % 2 === 0 ? ("add" as const) : ("remove" as const),
			})),
			recipientChanges: [],
			deviceAccessChanges: [],
		};
		setup({
			finish,
			loadDetail: vi.fn().mockResolvedValue(detail({ canFinish: true, accessDelta })),
			onCompleted,
		});
		await vi.waitFor(() => expect(document.body.textContent).toContain("Finish Team setup"));

		const finishButton = button("Finish Team setup");
		expect(finishButton.getAttribute("aria-disabled")).toBe("true");
		act(() => finishButton.click());
		expect(finish).not.toHaveBeenCalled();
		const summaries = [...document.querySelectorAll<HTMLElement>("details > summary")];
		expect(summaries).toHaveLength(1);
		expect(document.body.textContent).toContain("Legacy Project, 11 Project changes");
		for (const summary of summaries) act(() => summary.click());
		expect(finishButton.getAttribute("aria-disabled")).toBe("true");
		const confirmation = document.querySelector<HTMLInputElement>(
			".legacy-team-setup-confirmation input",
		);
		if (!confirmation) throw new Error("finish confirmation missing");
		confirmation.checked = true;
		act(() => {
			confirmation.dispatchEvent(new Event("change", { bubbles: true }));
		});
		for (const summary of summaries) {
			act(() => summary.click());
			act(() => summary.click());
		}
		expect(confirmation.checked).toBe(true);
		expect(finishButton.getAttribute("aria-disabled")).toBeNull();
		act(() => {
			finishButton.click();
			finishButton.click();
		});
		expect(finishButton.textContent).toBe("Finishing Team setup…");
		expect(document.body.textContent).toContain(
			"Checking the latest Team roster and applying all reviewed changes atomically",
		);
		expect(document.body.textContent).toContain(
			"No partial changes will be kept if this cannot finish",
		);
		expect(document.querySelector(".legacy-team-setup-card")?.getAttribute("aria-busy")).toBe(
			"true",
		);
		expect(finish).toHaveBeenCalledTimes(1);
		expect(finish).toHaveBeenCalledWith("opaque-candidate", {
			attemptId: "opaque-attempt",
			finishDigest: "opaque-finish-digest",
			confirmedAccessDeltaDigest: "opaque-access-digest",
			confirmedViewerAccessDeltaDigest: "opaque-viewer-access-digest",
		});
		expect(confirmation.getAttribute("aria-disabled")).toBe("true");
		expect(confirmation.getAttribute("aria-describedby")).toBeTruthy();
		act(() => confirmation.click());
		expect(confirmation.checked).toBe(true);

		pendingFinish.resolve({
			version: 1,
			status: "completed",
			teamRef: "opaque-team-ref",
			attemptId: "opaque-attempt",
			accessDeltaDigest: "opaque-access-digest",
			completedAt: "2026-08-25T00:00:00.000Z",
		});
		await vi.waitFor(() => expect(document.body.textContent).toContain("Team setup complete"));
		expect(document.activeElement?.id).toBe("legacy-team-setup-step-completed");
		expect(onCompleted).toHaveBeenCalledTimes(1);
	});

	it("disables review controls after a finish failure until recovery", async () => {
		const finish = vi.fn().mockRejectedValue(new Error("temporary failure"));
		setup({
			finish,
			loadDetail: vi.fn().mockResolvedValue(detail({ canFinish: true })),
		});
		const confirmation = await confirmFinish();

		const finishButton = button("Finish Team setup");
		act(() => finishButton.click());
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain("Team setup could not be finished"),
		);

		expect(confirmation.getAttribute("aria-disabled")).toBe("true");
		expect(finishButton.getAttribute("aria-disabled")).toBe("true");
		act(() => finishButton.click());
		expect(finish).toHaveBeenCalledTimes(1);
	});

	it("blocks final confirmation for an item error without blocking unrelated item edits", async () => {
		const firstDevice = device({
			deviceRef: "device-ref-one",
			displayName: "First laptop",
			decision: "excluded",
		});
		const secondDevice = device({
			deviceRef: "device-ref-two",
			displayName: "Second laptop",
			decision: "excluded",
		});
		const saveDecision = vi
			.fn()
			.mockRejectedValueOnce(new Error("temporary failure"))
			.mockResolvedValueOnce(detail({ canFinish: true, devices: [firstDevice, secondDevice] }));
		setup({
			loadDetail: vi
				.fn()
				.mockResolvedValue(detail({ canFinish: true, devices: [firstDevice, secondDevice] })),
			saveDecision,
		});
		await vi.waitFor(() => expect(document.body.textContent).toContain("Review and finish"));

		act(() => button("Devices").click());
		const excludeButtons = [...document.querySelectorAll<HTMLButtonElement>("button")].filter(
			(candidate) => candidate.textContent === "Exclude",
		);
		act(() => excludeButtons[0]?.click());
		await vi.waitFor(() => expect(document.body.textContent).toContain("could not be saved"));

		expect(excludeButtons[1]?.getAttribute("aria-disabled")).toBeNull();
		act(() => excludeButtons[1]?.click());
		await vi.waitFor(() => expect(saveDecision).toHaveBeenCalledTimes(2));
		act(() => button("Review").click());
		const confirmation = document.querySelector<HTMLInputElement>(
			".legacy-team-setup-confirmation input",
		);
		if (!confirmation) throw new Error("finish confirmation missing");
		expect(confirmation.getAttribute("aria-disabled")).toBe("true");
		expect(confirmation.getAttribute("aria-describedby")).toContain(
			"legacy-team-setup-item-errors",
		);
	});

	it("marks fallback refresh busy and ignores duplicate requests", async () => {
		const pendingRefresh = deferred<LegacyTeamSetupDetailResponseV1>();
		const refreshCandidate = vi.fn().mockReturnValue(pendingRefresh.promise);
		setup({
			loadDetail: vi.fn().mockResolvedValue(detail()),
			refreshCandidate,
		});
		await vi.waitFor(() => expect(document.body.textContent).toContain("Refresh Team setup"));

		const refresh = button("Refresh Team setup");
		act(() => {
			refresh.click();
			refresh.click();
		});

		expect(refreshCandidate).toHaveBeenCalledTimes(1);
		expect(refresh.getAttribute("aria-busy")).toBe("true");
		expect(refresh.getAttribute("aria-disabled")).toBe("true");
	});

	it("marks recovery retry busy and ignores duplicate requests", async () => {
		const pendingRefresh = deferred<LegacyTeamSetupDetailResponseV1>();
		const refreshCandidate = vi.fn().mockReturnValue(pendingRefresh.promise);
		setup({
			loadDetail: vi.fn().mockResolvedValue(detail({ draftState: "stale" })),
			refreshCandidate,
		});
		await vi.waitFor(() =>
			expect(document.getElementById("legacy-team-setup-retry")).not.toBeNull(),
		);

		const refresh = document.getElementById("legacy-team-setup-retry") as HTMLButtonElement;
		act(() => {
			refresh.click();
			refresh.click();
		});

		expect(refreshCandidate).toHaveBeenCalledTimes(1);
		expect(refresh.getAttribute("aria-busy")).toBe("true");
		expect(refresh.getAttribute("aria-disabled")).toBe("true");
	});

	it("guards busy refresh and retry controls before dispatch", () => {
		document.body.innerHTML = '<div id="legacyTeamSetupMount"></div>';
		const mount = document.getElementById("legacyTeamSetupMount");
		if (!(mount instanceof HTMLElement)) throw new Error("dialog mount missing");
		const onRefresh = vi.fn();
		const onRetry = vi.fn();
		const session = busyViewSession([
			{ scope: { kind: "global" }, message: "Reload required", retry: "load" },
			{
				scope: { kind: "device", itemRef: "device-ref-one" },
				message: "Retry this device change",
				retry: "load",
			},
		]);
		act(() =>
			render(
				<LegacyTeamSetupDialogView
					onAssign={vi.fn()}
					onClear={vi.fn()}
					onClose={vi.fn()}
					onCloseAutoFocus={vi.fn()}
					onDecide={vi.fn()}
					onFinish={vi.fn()}
					onMap={vi.fn()}
					onNavigate={vi.fn()}
					onOpenAutoFocus={vi.fn()}
					onRefresh={onRefresh}
					onRetry={onRetry}
					session={session}
				/>,
				mount,
			),
		);

		act(() => {
			document.getElementById("legacy-team-setup-retry")?.click();
			document.getElementById("legacy-team-setup-item-retry")?.click();
			button("Refresh Team setup").click();
		});

		expect(onRetry).not.toHaveBeenCalled();
		expect(onRefresh).not.toHaveBeenCalled();
	});

	it("hides unavailable item controls behind the recovery action", async () => {
		setup({
			loadDetail: vi.fn().mockResolvedValue(
				detail({
					conflictState: "team_setup_failed",
					devices: [device()],
					unresolvedDeviceCount: 1,
				}),
			),
		});
		await vi.waitFor(() =>
			expect(document.getElementById("legacy-team-setup-retry")).not.toBeNull(),
		);

		expect(document.querySelector(".legacy-team-device-row")).toBeNull();
	});

	it("ignores a completion refresh after closing and opening another Team", async () => {
		const completedRefresh = deferred<void>();
		const loadDetail = vi
			.fn()
			.mockResolvedValueOnce(detail({ canFinish: true }))
			.mockResolvedValueOnce(detail({ devices: [device()], unresolvedDeviceCount: 1 }));
		setup({
			finish: vi.fn().mockResolvedValue({
				version: 1,
				status: "completed",
				teamRef: "opaque-team-ref",
				attemptId: "opaque-attempt",
				accessDeltaDigest: "opaque-access-digest",
				completedAt: "2026-08-25T00:00:00.000Z",
			}),
			loadDetail,
			onCompleted: vi.fn().mockReturnValue(completedRefresh.promise),
		});
		await confirmFinish();
		act(() => button("Finish Team setup").click());
		await vi.waitFor(() => expect(document.body.textContent).toContain("Team setup complete"));

		act(() => dialogControls.onOpenChange?.(false));
		act(() => {
			openLegacyTeamSetup("another-candidate");
		});
		await vi.waitFor(() => expect(document.body.textContent).toContain("Review devices"));
		expect(document.body.textContent).not.toContain("Team setup complete. Sharing and Projects");

		await act(async () => {
			completedRefresh.resolve();
			await Promise.resolve();
		});
		expect(document.body.textContent).not.toContain("Sharing and Projects are up to date");
	});

	it("reuses an in-flight completion refresh when reopening the same attempt", async () => {
		const completedRefresh = deferred<void>();
		const completedDetail = detail({ draftState: "completed" });
		const onCompleted = vi.fn().mockReturnValue(completedRefresh.promise);
		setup({
			finish: vi.fn().mockResolvedValue({
				version: 1,
				status: "completed",
				teamRef: "opaque-team-ref",
				attemptId: "opaque-attempt",
				accessDeltaDigest: "opaque-access-digest",
				completedAt: "2026-08-25T00:00:00.000Z",
			}),
			loadDetail: vi
				.fn()
				.mockResolvedValueOnce(detail({ canFinish: true }))
				.mockResolvedValueOnce(completedDetail),
			onCompleted,
		});
		await confirmFinish();
		act(() => button("Finish Team setup").click());
		await vi.waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
		await vi.waitFor(() => expect(button("Close").getAttribute("aria-disabled")).toBeNull());

		act(() => dialogControls.onOpenChange?.(false));
		act(() => {
			openLegacyTeamSetup("opaque-candidate");
		});
		await vi.waitFor(() => expect(document.body.textContent).toContain("Team setup complete"));
		expect(onCompleted).toHaveBeenCalledTimes(1);

		await act(async () => {
			completedRefresh.reject(new Error("private refresh failure"));
			await Promise.resolve();
		});
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain(
				"Sharing or Projects could not be refreshed; use that view's Refresh control.",
			),
		);
		expect(document.body.textContent).not.toContain("private refresh failure");
	});

	it("refreshes completed surfaces again after the previous refresh settles", async () => {
		const onCompleted = vi.fn().mockResolvedValue(undefined);
		setup({
			loadDetail: vi.fn().mockResolvedValue(detail({ draftState: "completed" })),
			onCompleted,
		});
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain(
				"Team setup complete. Sharing and Projects are up to date.",
			),
		);
		expect(onCompleted).toHaveBeenCalledTimes(1);

		act(() => dialogControls.onOpenChange?.(false));
		act(() => {
			openLegacyTeamSetup("opaque-candidate");
		});

		await vi.waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(2));
	});

	it("offers an explicit server refresh when final confirmation is not ready", async () => {
		const refreshCandidate = vi.fn().mockResolvedValue(detail({ canFinish: true }));
		const loadDetail = vi.fn().mockResolvedValue(detail());
		setup({ loadDetail, refreshCandidate });
		await vi.waitFor(() => expect(document.body.textContent).toContain("Refresh Team setup"));
		expect(document.getElementById("legacy-team-setup-retry")).toBeNull();

		act(() => button("Refresh Team setup").click());

		await vi.waitFor(() => expect(document.body.textContent).toContain("Finish Team setup"));
		expect(refreshCandidate).toHaveBeenCalledWith("opaque-candidate");
		expect(loadDetail).toHaveBeenCalledTimes(1);
	});

	it("refreshes dependent views when an explicit refresh discovers completion", async () => {
		const onCompleted = vi.fn();
		const refreshCandidate = vi.fn().mockResolvedValue(
			detail({
				conflictState: "team_setup_conflict",
				draftState: "completed",
				devices: [device()],
				unresolvedDeviceCount: 1,
			}),
		);
		const loadDetail = vi.fn().mockResolvedValue(detail());
		setup({ loadDetail, onCompleted, refreshCandidate });
		await vi.waitFor(() => expect(document.body.textContent).toContain("Refresh Team setup"));

		act(() => button("Refresh Team setup").click());

		await vi.waitFor(() =>
			expect(document.body.textContent).toContain(
				"Team setup complete. Sharing and Projects are up to date.",
			),
		);
		expect(onCompleted).toHaveBeenCalledTimes(1);
		expect(document.querySelector('[role="alert"]')).toBeNull();
		expect(document.body.textContent).not.toContain("Review devices");
	});

	it("allows an unresolved stale draft to refresh from its current step", async () => {
		const refreshCandidate = vi
			.fn()
			.mockResolvedValue(detail({ devices: [device()], unresolvedDeviceCount: 1 }));
		const loadDetail = vi
			.fn()
			.mockResolvedValue(
				detail({ draftState: "stale", devices: [device()], unresolvedDeviceCount: 1 }),
			);
		setup({ loadDetail, refreshCandidate });

		await vi.waitFor(() =>
			expect(document.body.textContent).toContain("Retry loading current setup"),
		);
		expect(document.querySelector('[role="alert"]')?.textContent).toContain(
			"changed since it was last reviewed",
		);
		expect(document.getElementById("legacy-team-setup-retry")).not.toBeNull();
		expect(document.querySelector('button[aria-current="step"]')).toBeNull();

		act(() => document.getElementById("legacy-team-setup-retry")?.click());

		await vi.waitFor(() => expect(document.body.textContent).toContain("Review devices"));
		expect(refreshCandidate).toHaveBeenCalledWith("opaque-candidate");
		expect(loadDetail).toHaveBeenCalledTimes(1);
		expect(document.querySelector('[role="alert"]')).toBeNull();
	});

	it("offers refresh for a roster-unavailable draft from the Devices step", async () => {
		const unavailable = detail({
			conflictState: "team_setup_roster_unavailable",
			draftState: "stale",
			devices: [device()],
			unresolvedDeviceCount: 1,
		});
		const refreshCandidate = vi.fn().mockResolvedValue(
			detail({
				devices: [device()],
				unresolvedDeviceCount: 1,
			}),
		);
		setup({ loadDetail: vi.fn().mockResolvedValue(unavailable), refreshCandidate });

		await vi.waitFor(() =>
			expect(document.body.textContent).toContain("Retry loading current setup"),
		);
		expect(document.querySelector('button[aria-current="step"]')).toBeNull();
		expect(document.querySelector('[role="alert"]')?.textContent).toContain(
			"Team device details are temporarily unavailable",
		);

		act(() => document.getElementById("legacy-team-setup-retry")?.click());

		await vi.waitFor(() => expect(refreshCandidate).toHaveBeenCalledWith("opaque-candidate"));
	});

	it("shows Projects again when refresh returns a new setup attempt", async () => {
		const refreshCandidate = vi.fn();
		const oldProject = project({
			displayName: "Old automatic Project",
			resolution: "deterministic",
		});
		const newProject = project({
			displayName: "New automatic Project",
			projectRef: "new-project-ref",
			resolution: "deterministic",
		});
		const fresh = detail({
			attemptId: "new-attempt",
			canFinish: true,
			projects: [newProject],
		});
		refreshCandidate.mockResolvedValue(fresh);
		const loadDetail = vi.fn().mockResolvedValue(
			detail({
				attemptId: "old-attempt",
				draftState: "stale",
				projects: [oldProject],
			}),
		);
		setup({ loadDetail, refreshCandidate });

		await vi.waitFor(() => expect(document.body.textContent).toContain("Current setup details"));
		act(() => document.getElementById("legacy-team-setup-retry")?.click());

		await vi.waitFor(() => expect(document.body.textContent).toContain("New automatic Project"));
		expect(document.querySelector('button[aria-current="step"]')?.textContent).toBe("Projects");
		expect(document.body.textContent).not.toContain("Review and finish");
	});

	it("reports a refresh failure as a refresh failure without private details", async () => {
		const refreshCandidate = vi.fn().mockRejectedValue(new Error("private refresh response"));
		setup({ loadDetail: vi.fn().mockResolvedValue(detail()), refreshCandidate });
		await vi.waitFor(() => expect(document.body.textContent).toContain("Refresh Team setup"));

		act(() => button("Refresh Team setup").click());

		await vi.waitFor(() => {
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(
				"Team setup could not be refreshed",
			);
		});
		expect(document.body.textContent).not.toContain("private refresh response");
		expect(document.body.textContent).not.toContain("device change could not be saved");
	});

	it("states that a roster failure during Finish applied no changes", async () => {
		setup({
			finish: vi
				.fn()
				.mockRejectedValue(new LegacyTeamSetupApiError(503, "team_setup_roster_unavailable")),
			loadDetail: vi.fn().mockResolvedValue(detail({ canFinish: true })),
		});
		await confirmFinish();
		act(() => button("Finish Team setup").click());

		await vi.waitFor(() =>
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(
				"setup was not finished and no changes were applied",
			),
		);
		expect(document.body.textContent).toContain("Retry loading current setup");
		expect(document.body.textContent).not.toContain("team_setup_roster_unavailable");
	});

	it("fails closed and resets confirmation when finish evidence becomes stale", async () => {
		const accessDelta = (identityDisplayName: string): LegacyTeamSetupAccessDeltaV1 => ({
			teamChanges: [],
			membershipChanges: [
				{
					teamRef: "opaque-team-ref",
					teamDisplayName: "Example Team",
					identityRef: "opaque-identity-ref",
					identityDisplayName,
					change: "add",
				},
			],
			projectChanges: [],
			recipientChanges: [],
			deviceAccessChanges: [],
		});
		const initial = detail({ canFinish: true, accessDelta: accessDelta("Alex") });
		const refreshed = detail({
			canFinish: true,
			accessDelta: accessDelta("Sam"),
			viewerAccessDeltaDigest: "fresh-viewer-access-digest",
		});
		const loadDetail = vi.fn().mockResolvedValueOnce(initial).mockResolvedValueOnce(refreshed);
		const refreshCandidate = vi.fn().mockResolvedValue(refreshed);
		const finish = vi
			.fn()
			.mockRejectedValue(new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale"));
		setup({ finish, loadDetail, refreshCandidate });
		await confirmFinish();
		act(() => button("Finish Team setup").click());

		await vi.waitFor(() =>
			expect(document.body.textContent).toContain("changed since it was last reviewed"),
		);
		expect(document.querySelector('[role="alert"]')?.textContent).toContain(
			"changed since it was last reviewed",
		);
		expect(loadDetail).toHaveBeenCalledTimes(2);
		expect(finish).toHaveBeenCalledWith("opaque-candidate", {
			attemptId: "opaque-attempt",
			finishDigest: "opaque-finish-digest",
			confirmedAccessDeltaDigest: "opaque-access-digest",
			confirmedViewerAccessDeltaDigest: "opaque-viewer-access-digest",
		});
		expect(document.querySelector(".legacy-team-setup-confirmation input")).toBeNull();
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).toBeNull());
		expect(refreshCandidate).toHaveBeenCalledTimes(1);
		const refreshedConfirmation = document.querySelector<HTMLInputElement>(
			".legacy-team-setup-confirmation input",
		);
		expect(refreshedConfirmation?.checked).toBe(false);
		expect(document.body.textContent).toContain("Add Sam to Example Team.");
		expect(button("Finish Team setup").getAttribute("aria-disabled")).toBe("true");
	});

	it.each(["completed", "ready", "stale"] as const)(
		"accepts only completed fallback details after stale refresh: %s",
		async (fallback) => {
			const initial = detail({ canFinish: true });
			const loadDetail = vi
				.fn()
				.mockResolvedValueOnce(initial)
				.mockResolvedValueOnce(initial)
				.mockImplementationOnce(async () => {
					if (fallback === "stale")
						throw new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale");
					return fallback === "completed" ? detail({ draftState: "completed" }) : initial;
				});
			const stale = new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale");
			const finish = vi.fn().mockRejectedValue(stale);
			const refreshCandidate = vi.fn().mockRejectedValue(stale);
			const onCompleted = vi.fn().mockResolvedValue(undefined);
			setup({ loadDetail, finish, refreshCandidate, onCompleted });
			await confirmFinish();
			act(() => button("Finish Team setup").click());
			await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
			expect(loadDetail).toHaveBeenCalledTimes(2);
			expect(document.querySelector(".legacy-team-setup-confirmation input")).toBeNull();

			act(() => document.getElementById("legacy-team-setup-retry")?.click());
			await vi.waitFor(() => {
				expect(refreshCandidate).toHaveBeenCalledTimes(1);
				expect(button("Retry")).toBeTruthy();
			});
			// Refresh recovery intentionally skips loadDetail; the next Retry must load it.
			expect(loadDetail).toHaveBeenCalledTimes(2);
			expect(
				document.querySelector<HTMLInputElement>(".legacy-team-setup-confirmation input")?.checked,
			).toBe(false);
			expect(button("Finish Team setup").getAttribute("aria-disabled")).toBe("true");
			act(() => button("Retry").click());
			if (fallback === "completed") {
				await vi.waitFor(() => expect(document.body.textContent).toContain("Team setup complete"));
				expect(onCompleted).toHaveBeenCalledTimes(1);
				expect(document.querySelector('[role="alert"]')).toBeNull();
			} else {
				await vi.waitFor(() => {
					expect(loadDetail).toHaveBeenCalledTimes(3);
					expect(document.querySelector('[role="alert"]')?.textContent).toContain(
						"changed since it was last reviewed",
					);
					expect(document.querySelector(".legacy-team-setup-confirmation input")).toBeNull();
				});
				expect(onCompleted).not.toHaveBeenCalled();
				act(() => document.getElementById("legacy-team-setup-retry")?.click());
				await vi.waitFor(() => {
					expect(refreshCandidate).toHaveBeenCalledTimes(2);
					expect(button("Retry")).toBeTruthy();
				});
				expect(button("Finish Team setup").getAttribute("aria-disabled")).toBe("true");
			}
			expect(loadDetail).toHaveBeenCalledTimes(3);
			expect(refreshCandidate).toHaveBeenCalledTimes(fallback === "completed" ? 1 : 2);
			expect(finish).toHaveBeenCalledTimes(1);
			expect(finish).toHaveBeenCalledWith("opaque-candidate", {
				attemptId: "opaque-attempt",
				finishDigest: "opaque-finish-digest",
				confirmedAccessDeltaDigest: "opaque-access-digest",
				confirmedViewerAccessDeltaDigest: "opaque-viewer-access-digest",
			});
		},
	);

	it("treats a stale finish recovery that is already completed as success", async () => {
		const onCompleted = vi.fn().mockRejectedValue(new Error("private refresh failure"));
		const loadDetail = vi
			.fn()
			.mockResolvedValueOnce(detail({ canFinish: true }))
			.mockResolvedValueOnce(detail({ draftState: "completed" }));
		setup({
			finish: vi
				.fn()
				.mockRejectedValue(new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale")),
			loadDetail,
			onCompleted,
		});
		await confirmFinish();
		act(() => button("Finish Team setup").click());

		await vi.waitFor(() => {
			expect(document.body.textContent).toContain("Team setup complete");
			expect(document.body.textContent).toContain(
				"Sharing or Projects could not be refreshed; use that view's Refresh control.",
			);
		});
		expect(document.querySelector('[role="alert"]')).toBeNull();
		expect(onCompleted).toHaveBeenCalledTimes(1);
		expect(document.body.textContent).not.toContain("private refresh failure");
	});

	it("focuses explicit step navigation and restores the connected trigger on dismissal", async () => {
		const loadDetail = vi.fn().mockResolvedValue(detail({ unresolvedProjectCount: 1 }));
		const { trigger } = setup(loadDetail);
		await vi.waitFor(() => {
			expect(document.body.textContent).toContain("Review Projects");
		});

		const preventOpenDefault = vi.fn();
		act(() => dialogControls.onOpenAutoFocus?.({ preventDefault: preventOpenDefault }));
		expect(preventOpenDefault).toHaveBeenCalled();
		expect(document.activeElement?.id).toBe("legacy-team-setup-title");

		act(() => {
			[...document.querySelectorAll<HTMLButtonElement>("button")]
				.find((button) => button.textContent === "Devices")
				?.click();
		});
		await vi.waitFor(() => {
			expect(document.activeElement?.id).toBe("legacy-team-setup-step-devices");
		});
		const reviewButton = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent === "Review",
		);
		expect(reviewButton?.getAttribute("aria-describedby")).toBe("legacy-team-setup-block-projects");
		expect(document.getElementById("legacy-team-setup-block-projects")).not.toBeNull();
		act(() => {
			[...document.querySelectorAll<HTMLButtonElement>("button")]
				.find((button) => button.textContent === "Devices")
				?.click();
		});

		act(() => dialogControls.onOpenChange?.(false));
		expect(document.getElementById("legacyTeamSetupDialog")).toBeNull();
		const preventCloseDefault = vi.fn();
		act(() => dialogControls.onCloseAutoFocus?.({ preventDefault: preventCloseDefault }));
		expect(preventCloseDefault).toHaveBeenCalled();
		expect(document.activeElement).toBe(trigger);

		trigger.focus();
		act(() => {
			openLegacyTeamSetup("opaque-candidate");
		});
		act(() => dialogControls.onOpenAutoFocus?.({ preventDefault: vi.fn() }));
		await vi.waitFor(() => {
			expect(loadDetail).toHaveBeenCalledTimes(2);
		});
		expect(document.activeElement?.id).toBe("legacy-team-setup-title");
		const triggerPanel = document.getElementById("team-setup-panel");
		if (!(triggerPanel instanceof HTMLElement)) throw new Error("trigger panel missing");
		triggerPanel.style.display = "none";
		act(() => dialogControls.onOpenChange?.(false));
		act(() => dialogControls.onCloseAutoFocus?.({ preventDefault: vi.fn() }));
		expect(document.activeElement?.id).toBe("tabBtn-sharing");

		triggerPanel.style.display = "";
		if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
		expect(document.activeElement).toBe(document.body);
		act(() => {
			openLegacyTeamSetup("opaque-candidate");
		});
		await vi.waitFor(() => {
			expect(loadDetail).toHaveBeenCalledTimes(3);
		});
		act(() => dialogControls.onOpenChange?.(false));
		act(() => dialogControls.onCloseAutoFocus?.({ preventDefault: vi.fn() }));
		expect(document.activeElement?.id).toBe("tabBtn-sharing");
	});
});

describe("legacy Team setup device suggestions", () => {
	it.each([
		["self", "identity-ref-alex", "Current assignment: Alex · verified active assignment"],
		["label", "", "This computer lists it as Alex. Confirm the person who uses that device."],
	] as const)(
		"pre-fills a %s assignment only when it is this device's own",
		async (identityEvidence, selected, evidenceText) => {
			// Arrange: this computer records the device under Alex.
			const recorded = device({
				existingIdentityRef: "identity-ref-alex",
				suggestedIdentityRef: identityEvidence === "self" ? "identity-ref-alex" : null,
				verifiedEvidenceKind: "active_assignment",
				identityEvidence,
				expectation: { kind: "existing", assignmentVersion: 7, identityRef: "identity-ref-alex" },
			});
			const loadDetail = vi
				.fn()
				.mockResolvedValue(
					detail({ devices: [recorded], identityChoices: identities, unresolvedDeviceCount: 1 }),
				);
			// Act
			setup({ loadDetail });
			const select = await vi.waitFor(() => {
				const match = document.querySelector<HTMLSelectElement>(".legacy-team-device-select");
				if (!match) throw new Error("identity select missing");
				return match;
			});
			// Assert
			expect(select.value).toBe(selected);
			expect(document.querySelector(".legacy-team-device-evidence")?.textContent).toContain(
				evidenceText,
			);
		},
	);
});

describe("Team setup assigns a device to someone new", () => {
	async function chooseSomeoneNew(
		name: string,
		saveAssignment = vi
			.fn()
			.mockResolvedValue(
				detail({ devices: [device()], identityChoices: identities, unresolvedDeviceCount: 1 }),
			),
	) {
		setup({
			loadDetail: vi
				.fn()
				.mockResolvedValue(
					detail({ devices: [device()], identityChoices: identities, unresolvedDeviceCount: 1 }),
				),
			saveAssignment,
		});
		const select = await vi.waitFor(() => {
			const match = document.querySelector<HTMLSelectElement>(".legacy-team-device-select");
			if (!match) throw new Error("identity select missing");
			return match;
		});
		act(() => {
			select.value = "new-person";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		const input = document.querySelector<HTMLInputElement>(".legacy-team-device-new-person");
		if (!input) throw new Error("name field missing");
		act(() => {
			input.value = name;
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		return { saveAssignment };
	}

	it("saves the assignment with the new person's name", async () => {
		// Arrange
		const { saveAssignment } = await chooseSomeoneNew("  Casey   Park ");

		// Act
		act(() => button("Save assignment").click());

		// Assert
		await vi.waitFor(() => expect(saveAssignment).toHaveBeenCalledOnce());
		expect(saveAssignment).toHaveBeenCalledWith("opaque-candidate", "device-ref-one", {
			attemptId: "opaque-attempt",
			newPersonName: "Casey Park",
			expectation: { kind: "absent" },
		});
	});

	it.each([
		["", "Enter the name of the person who uses this device."],
		["123e4567-e89b-12d3-a456-426614174000", "Enter a human-readable name."],
	])("explains why %j can't be saved", async (name, message) => {
		const { saveAssignment } = await chooseSomeoneNew(name);

		act(() => button("Save assignment").click());

		expect(button("Save assignment").getAttribute("aria-disabled")).toBe("true");
		expect(document.querySelector(".legacy-team-device-row")?.textContent).toContain(message);
		expect(saveAssignment).not.toHaveBeenCalled();
	});

	it("lets you fix a name the server says is already listed and save again", async () => {
		// Arrange: two people can share a name, so only the server can tell it's taken.
		const saveAssignment = vi
			.fn()
			.mockRejectedValueOnce(new LegacyTeamSetupApiError(409, "team_setup_person_listed"))
			.mockResolvedValue(
				detail({ devices: [device()], identityChoices: identities, unresolvedDeviceCount: 1 }),
			);
		await chooseSomeoneNew("Alex", saveAssignment);

		// Act
		act(() => button("Save assignment").click());
		const row = document.querySelector(".legacy-team-device-row");
		await vi.waitFor(() =>
			expect(row?.textContent).toContain(
				"Someone with that name is already listed. Nothing was saved. Choose them from the list, or enter a different name.",
			),
		);
		const input = document.querySelector<HTMLInputElement>(".legacy-team-device-new-person");

		// Assert: the controls stay usable and no Retry is needed.
		expect(input?.disabled).toBe(false);
		expect(document.getElementById("legacy-team-setup-item-retry")).toBeNull();

		// Act: correct the name and save again.
		act(() => {
			if (!input) return;
			input.value = "Alex Morgan";
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		act(() => button("Save assignment").click());

		// Assert
		await vi.waitFor(() => expect(saveAssignment).toHaveBeenCalledTimes(2));
		expect(saveAssignment).toHaveBeenLastCalledWith(
			"opaque-candidate",
			"device-ref-one",
			expect.objectContaining({ newPersonName: "Alex Morgan" }),
		);
	});
});

describe("Team setup dialog recovery from stale links", () => {
	it("renders the close X immediately without waiting for icon initialization", () => {
		setup(vi.fn().mockResolvedValue(detail()));
		const close = document.querySelector<HTMLButtonElement>(
			'.legacy-team-setup-card button[aria-label="Close Set up Team"]',
		);
		expect(close?.querySelector("svg.modal-close-button-icon path")?.getAttribute("d")).toBe(
			"M18 6 6 18M6 6l12 12",
		);
	});

	it("refreshes a superseded initial setup link only after an explicit retry", async () => {
		const loadDetail = vi
			.fn()
			.mockRejectedValue(new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale"));
		const refreshCandidate = vi.fn().mockResolvedValue(detail({ devices: [device()] }));
		setup({ loadDetail, refreshCandidate });

		await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
		expect(loadDetail).toHaveBeenCalledTimes(2);
		expect(refreshCandidate).not.toHaveBeenCalled();
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() => expect(document.body.textContent).toContain("Set up Example Team"));
		expect(refreshCandidate).toHaveBeenCalledWith("opaque-candidate");
		expect(document.querySelector('[role="alert"]')).toBeNull();
	});

	it("identifies coordinator unavailability while refreshing a stale setup link", async () => {
		const loadDetail = vi
			.fn()
			.mockRejectedValue(new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale"));
		const refreshCandidate = vi
			.fn()
			.mockRejectedValue(new LegacyTeamSetupApiError(503, "team_setup_roster_unavailable"));
		setup({ loadDetail, refreshCandidate });

		await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() =>
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(
				"coordinator connection",
			),
		);
		expect(document.querySelector('[role="alert"]')?.textContent).not.toContain(
			"changed since it was last reviewed",
		);
		expect(document.body.textContent).not.toContain("team_setup_roster_unavailable");
	});

	it("keeps stale-state guidance if refreshing also reports a stale link", async () => {
		setup({
			loadDetail: vi
				.fn()
				.mockRejectedValue(new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale")),
			refreshCandidate: vi
				.fn()
				.mockRejectedValue(new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale")),
		});
		await vi.waitFor(() =>
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(
				"changed since it was last reviewed",
			),
		);
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() => expect(document.body.textContent).toContain("Retry"));
		expect(document.querySelector('[role="alert"]')?.textContent).not.toContain(
			"coordinator connection",
		);
	});

	it("uses the refreshed unavailable reason instead of the original stale error", async () => {
		setup({
			loadDetail: vi
				.fn()
				.mockRejectedValue(new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale")),
			refreshCandidate: vi.fn().mockResolvedValue(
				detail({
					conflictState: "team_setup_roster_unavailable",
					draftState: "stale",
				}),
			),
		});
		await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() =>
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(
				"coordinator connection",
			),
		);
		expect(document.querySelector('[role="alert"]')?.textContent).not.toContain(
			"changed since it was last reviewed",
		);
	});
});

describe("Team setup dialog completion races during load", () => {
	it("checks completed detail after the follow-up read reports a completion conflict", async () => {
		const loadDetail = vi
			.fn()
			.mockRejectedValueOnce(new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale"))
			.mockRejectedValueOnce(new LegacyTeamSetupApiError(409, "team_setup_completion_conflict"))
			.mockResolvedValueOnce(detail({ draftState: "completed" }));
		const refreshCandidate = vi.fn();
		setup({ loadDetail, refreshCandidate });
		await vi.waitFor(() =>
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(
				"Retry to load the completed setup",
			),
		);
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() => expect(document.body.textContent).toContain("Team setup complete"));
		expect(loadDetail).toHaveBeenCalledTimes(3);
		expect(refreshCandidate).not.toHaveBeenCalled();
	});

	it("reads a completed setup before attempting to refresh a stale initial detail", async () => {
		const loadDetail = vi
			.fn()
			.mockRejectedValueOnce(new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale"))
			.mockResolvedValueOnce(detail({ draftState: "completed" }));
		const refreshCandidate = vi.fn();
		setup({ loadDetail, refreshCandidate });
		await vi.waitFor(() => expect(document.body.textContent).toContain("Team setup complete"));
		expect(loadDetail).toHaveBeenCalledTimes(2);
		expect(refreshCandidate).not.toHaveBeenCalled();
	});

	it("checks completion after refresh reports another stale state", async () => {
		const loadDetail = vi
			.fn()
			.mockRejectedValueOnce(new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale"))
			.mockRejectedValueOnce(new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale"))
			.mockResolvedValueOnce(detail({ draftState: "completed" }));
		const refreshCandidate = vi
			.fn()
			.mockRejectedValue(new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale"));
		setup({ loadDetail, refreshCandidate });
		await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() => expect(refreshCandidate).toHaveBeenCalledOnce());
		await vi.waitFor(() =>
			expect(
				document.getElementById("legacy-team-setup-retry")?.getAttribute("aria-disabled"),
			).toBeNull(),
		);
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() => expect(document.body.textContent).toContain("Team setup complete"));
		expect(loadDetail).toHaveBeenCalledTimes(3);
		expect(refreshCandidate).toHaveBeenCalledTimes(1);
	});
});

describe("Team setup completion check recovery", () => {
	it("rejects an obsolete ready draft after a transient completion-check failure", async () => {
		const loadDetail = vi
			.fn()
			.mockRejectedValueOnce(new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale"))
			.mockRejectedValueOnce(new LegacyTeamSetupApiError(503, "team_setup_completion_unavailable"))
			.mockRejectedValueOnce(new Error("temporary read failure"))
			.mockResolvedValueOnce(detail({ canFinish: true }));
		const refreshCandidate = vi.fn();
		setup({ loadDetail, refreshCandidate });
		await vi.waitFor(() =>
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(
				"Team setup completion could not be checked",
			),
		);
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() =>
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(
				"details are temporarily unavailable",
			),
		);
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() => expect(loadDetail).toHaveBeenCalledTimes(4));
		await vi.waitFor(() =>
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(
				"changed since it was last reviewed",
			),
		);
		expect(document.querySelector(".legacy-team-setup-confirmation input")).toBeNull();
		expect(refreshCandidate).not.toHaveBeenCalled();
	});

	it.each([
		new Error("private follow-up transport failure"),
		new LegacyTeamSetupApiError(503, "team_setup_failed"),
	])("keeps completion-check read failures on a read-only retry (%s)", async (readError) => {
		const loadDetail = vi
			.fn()
			.mockRejectedValueOnce(new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale"))
			.mockRejectedValueOnce(new LegacyTeamSetupApiError(503, "team_setup_completion_unavailable"))
			.mockRejectedValueOnce(readError)
			.mockResolvedValueOnce(detail({ draftState: "completed" }));
		const refreshCandidate = vi.fn();
		setup({ loadDetail, refreshCandidate });
		await vi.waitFor(() =>
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(
				"Team setup completion could not be checked",
			),
		);
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() =>
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(
				"details are temporarily unavailable",
			),
		);
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() => expect(document.body.textContent).toContain("Team setup complete"));
		expect(loadDetail).toHaveBeenCalledTimes(4);
		expect(refreshCandidate).not.toHaveBeenCalled();
		expect(document.body.textContent).not.toContain("private follow-up transport failure");
	});

	it("keeps coordinator guidance and a read-only retry after completion cannot be checked", async () => {
		const loadDetail = vi
			.fn()
			.mockRejectedValueOnce(new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale"))
			.mockRejectedValueOnce(new LegacyTeamSetupApiError(503, "team_setup_completion_unavailable"))
			.mockResolvedValueOnce(detail({ draftState: "completed" }));
		const refreshCandidate = vi.fn();
		setup({ loadDetail, refreshCandidate });
		await vi.waitFor(() =>
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(
				"Team setup completion could not be checked",
			),
		);
		expect(document.querySelector('[role="alert"]')?.textContent).toContain(
			"Check the coordinator connection",
		);
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() => expect(document.body.textContent).toContain("Team setup complete"));
		expect(loadDetail).toHaveBeenCalledTimes(3);
		expect(refreshCandidate).not.toHaveBeenCalled();
	});
});

describe("Team setup follow-up read failures", () => {
	it.each([
		{
			name: "coordinator roster",
			readError: () => new LegacyTeamSetupApiError(503, "team_setup_roster_unavailable"),
			guidance: "Check the coordinator connection and settings, then retry loading",
			privateCopy: "team_setup_roster_unavailable",
		},
		{
			name: "transport",
			readError: () => new Error("private transport failure"),
			guidance: "Retry to check the latest details",
			privateCopy: "private transport failure",
		},
		{
			name: "API error",
			readError: () => new LegacyTeamSetupApiError(503, "team_setup_failed"),
			guidance: "Retry to check the latest details",
			privateCopy: "team_setup_failed",
		},
	] as const)(
		"retries a failed $name follow-up read before offering an explicit refresh",
		async ({ readError, guidance, privateCopy }) => {
			// Each failure keeps its own error and user-facing guidance.
			const loadDetail = vi
				.fn()
				.mockRejectedValueOnce(new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale"))
				.mockRejectedValueOnce(readError())
				.mockResolvedValueOnce(detail());
			const refreshCandidate = vi.fn().mockResolvedValue(detail());
			setup({ loadDetail, refreshCandidate });

			// Read-only recovery must precede the explicit refresh.
			await vi.waitFor(() =>
				expect(document.querySelector('[role="alert"]')?.textContent).toContain(guidance),
			);
			expect(document.body.textContent).not.toContain(privateCopy);
			act(() => document.getElementById("legacy-team-setup-retry")?.click());
			await vi.waitFor(() =>
				expect(document.querySelector('[role="alert"]')?.textContent).toContain(
					"changed since it was last reviewed",
				),
			);
			expect(refreshCandidate).not.toHaveBeenCalled();
			act(() => document.getElementById("legacy-team-setup-retry")?.click());
			await vi.waitFor(() => expect(document.body.textContent).toContain("Set up Example Team"));
			expect(loadDetail).toHaveBeenCalledTimes(3);
			expect(refreshCandidate).toHaveBeenCalledOnce();
			expect(document.body.textContent).not.toContain(privateCopy);
			expect(document.body.textContent).not.toContain("private transport failure");
		},
	);
});

describe("Team setup repeated read failures", () => {
	it("rejects an obsolete ready draft until the user explicitly refreshes", async () => {
		const ready = detail({ canFinish: true });
		const loadDetail = vi
			.fn()
			.mockRejectedValueOnce(new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale"))
			.mockRejectedValueOnce(new LegacyTeamSetupApiError(503, "team_setup_roster_unavailable"))
			.mockResolvedValueOnce(ready);
		const refreshCandidate = vi.fn().mockResolvedValue(ready);
		setup({ loadDetail, refreshCandidate });
		await vi.waitFor(() =>
			expect(document.querySelector('[role="alert"]')?.textContent).toContain("retry loading"),
		);
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() => expect(loadDetail).toHaveBeenCalledTimes(3));
		await vi.waitFor(() =>
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(
				"changed since it was last reviewed",
			),
		);
		expect(document.querySelector(".legacy-team-setup-confirmation input")).toBeNull();
		expect(refreshCandidate).not.toHaveBeenCalled();
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() => expect(refreshCandidate).toHaveBeenCalledOnce());
		await vi.waitFor(() =>
			expect(
				document.querySelector<HTMLInputElement>(".legacy-team-setup-confirmation input")?.checked,
			).toBe(false),
		);
	});

	it.each([
		{
			failure: new LegacyTeamSetupApiError(503, "team_setup_roster_unavailable"),
			message: "Team device details are temporarily unavailable",
		},
		{
			failure: new Error("private transport failure"),
			message: "current Team setup could not be loaded",
		},
	])("keeps Retry read-only after repeated $message", async ({ failure, message }) => {
		const loadDetail = vi
			.fn()
			.mockRejectedValueOnce(new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale"))
			.mockRejectedValueOnce(failure)
			.mockRejectedValueOnce(failure)
			.mockResolvedValueOnce(detail({ draftState: "completed" }));
		const refreshCandidate = vi.fn();
		setup({ loadDetail, refreshCandidate });
		await vi.waitFor(() =>
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(message),
		);
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() => expect(loadDetail).toHaveBeenCalledTimes(3));
		await vi.waitFor(() =>
			expect(
				document.getElementById("legacy-team-setup-retry")?.getAttribute("aria-disabled"),
			).toBeNull(),
		);
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() => expect(document.body.textContent).toContain("Team setup complete"));
		expect(loadDetail).toHaveBeenCalledTimes(4);
		expect(refreshCandidate).not.toHaveBeenCalled();
	});
});

describe("Team setup completion-only read failure", () => {
	it.each(["team_setup_completion_conflict", "team_setup_completion_invalid"] as const)(
		"hides the old confirmation while completion remains unresolved: %s",
		async (code) => {
			const initial = detail({ canFinish: true });
			const stale = new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale");
			const loadDetail = vi
				.fn()
				.mockResolvedValueOnce(initial)
				.mockResolvedValueOnce(initial)
				.mockRejectedValueOnce(new LegacyTeamSetupApiError(409, code));
			const refreshCandidate = vi.fn().mockRejectedValue(stale);
			setup({ loadDetail, finish: vi.fn().mockRejectedValue(stale), refreshCandidate });
			await confirmFinish();
			act(() => button("Finish Team setup").click());
			await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
			act(() => document.getElementById("legacy-team-setup-retry")?.click());
			await vi.waitFor(() => expect(refreshCandidate).toHaveBeenCalledOnce());
			await vi.waitFor(() =>
				expect(
					document.getElementById("legacy-team-setup-retry")?.getAttribute("aria-disabled"),
				).toBeNull(),
			);
			act(() => document.getElementById("legacy-team-setup-retry")?.click());
			await vi.waitFor(() =>
				expect(document.querySelector('[role="alert"]')?.textContent).toContain(
					code === "team_setup_completion_conflict"
						? "Another device completed this Team"
						: "completed Team setup could not be verified",
				),
			);
			expect(document.querySelector(".legacy-team-setup-confirmation input")).toBeNull();
		},
	);

	it("keeps the old confirmation hidden until a completed detail is confirmed", async () => {
		const initial = detail({ canFinish: true });
		const loadDetail = vi
			.fn()
			.mockResolvedValueOnce(initial)
			.mockResolvedValueOnce(initial)
			.mockRejectedValueOnce(new Error("detail unavailable"))
			.mockResolvedValueOnce(initial);
		const stale = new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale");
		const refreshCandidate = vi.fn().mockRejectedValue(stale);
		const onCompleted = vi.fn();
		setup({ loadDetail, finish: vi.fn().mockRejectedValue(stale), refreshCandidate, onCompleted });
		await confirmFinish();
		act(() => button("Finish Team setup").click());
		await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() => expect(refreshCandidate).toHaveBeenCalledOnce());
		await vi.waitFor(() =>
			expect(
				document.getElementById("legacy-team-setup-retry")?.getAttribute("aria-disabled"),
			).toBeNull(),
		);
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() =>
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(
				"details are temporarily unavailable",
			),
		);
		expect(document.querySelector(".legacy-team-setup-confirmation input")).toBeNull();
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() => expect(loadDetail).toHaveBeenCalledTimes(4));
		await vi.waitFor(() =>
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(
				"changed since it was last reviewed",
			),
		);
		expect(refreshCandidate).toHaveBeenCalledOnce();
		expect(onCompleted).not.toHaveBeenCalled();
		expect(document.querySelector(".legacy-team-setup-confirmation input")).toBeNull();
	});
});

describe("Team setup follow-up load error presentation", () => {
	it("hides a previously ready confirmation during a global read failure", () => {
		document.body.innerHTML = '<div id="legacyTeamSetupMount"></div>';
		const mount = document.getElementById("legacyTeamSetupMount");
		if (!(mount instanceof HTMLElement)) throw new Error("Team setup mount missing");
		const active = busyViewSession([]);
		const load: SetupEffect = {
			kind: "load",
			candidateRef: active.candidateRef,
			refresh: false,
			focusOnOutcome: true,
			status: "running",
			generation: active.generation,
			id: "follow-up-load",
		};
		const state: OpenSetupSessionState = {
			...active,
			view: detail({ canFinish: true }),
			step: "review",
			commands: [load],
			errors: [],
		};
		const session = reduceSetupSession(state, {
			type: "effect_outcome",
			outcome: {
				status: "failure",
				generation: load.generation,
				id: load.id,
				kind: "load",
				cause: new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale"),
				recoveryCause: new Error("private transport failure"),
			},
		});
		if (session.status !== "open") throw new Error("Team setup session closed unexpectedly");
		expect(session.errors[0]?.hideStaleView).toBe(true);
		act(() =>
			render(
				<LegacyTeamSetupDialogView
					onAssign={vi.fn()}
					onClear={vi.fn()}
					onClose={vi.fn()}
					onCloseAutoFocus={vi.fn()}
					onDecide={vi.fn()}
					onFinish={vi.fn()}
					onMap={vi.fn()}
					onNavigate={vi.fn()}
					onOpenAutoFocus={vi.fn()}
					onRefresh={vi.fn()}
					onRetry={vi.fn()}
					session={session}
				/>,
				mount,
			),
		);
		expect(document.body.textContent).toContain("Current setup details are unavailable");
		expect(document.body.textContent).toContain("Retry to check the latest details");
		expect(document.querySelector(".legacy-team-setup-confirmation input")).toBeNull();
	});
});

describe("Team setup stale retry lifecycle", () => {
	it("blocks dismissal and switching Teams during an explicitly requested refresh", async () => {
		const pendingRefresh = deferred<LegacyTeamSetupDetailResponseV1>();
		const loadDetail = vi
			.fn()
			.mockRejectedValue(new LegacyTeamSetupApiError(409, "team_setup_confirmation_stale"));
		const refreshCandidate = vi.fn().mockReturnValue(pendingRefresh.promise);
		setup({ loadDetail, refreshCandidate });
		await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
		expect(refreshCandidate).not.toHaveBeenCalled();
		act(() => document.getElementById("legacy-team-setup-retry")?.click());
		await vi.waitFor(() => expect(refreshCandidate).toHaveBeenCalledOnce());
		act(() => document.querySelector<HTMLButtonElement>(".modal-footer button")?.click());
		act(() => dialogControls.onOpenChange?.(false));
		act(() => {
			openLegacyTeamSetup("other-candidate");
		});
		expect(document.querySelector('[role="dialog"]')).not.toBeNull();
		expect(loadDetail).toHaveBeenCalledTimes(2);
		pendingRefresh.resolve(detail());
		await vi.waitFor(() => expect(document.body.textContent).toContain("Set up Example Team"));
	});
});

describe("Team setup after a name the server says is already listed", () => {
	// An included device whose saved person is Alex, in a setup that's ready to finish.
	const includedDevice = device({
		existingIdentityRef: "identity-ref-alex",
		suggestedIdentityRef: null,
		verifiedEvidenceKind: "active_assignment",
		decision: "included",
		targetIdentityRef: "identity-ref-alex",
		expectation: { kind: "existing", assignmentVersion: 7, identityRef: "identity-ref-alex" },
	});

	async function tryListedNameThenChoose(identityRef: string | null) {
		const finish = vi.fn().mockResolvedValue(undefined);
		setup({
			loadDetail: vi
				.fn()
				.mockResolvedValue(
					detail({ canFinish: true, devices: [includedDevice], identityChoices: identities }),
				),
			saveAssignment: vi
				.fn()
				.mockRejectedValue(new LegacyTeamSetupApiError(409, "team_setup_person_listed")),
			finish,
		});
		await vi.waitFor(() =>
			expect(document.querySelector('button[aria-current="step"]')).not.toBeNull(),
		);
		act(() => button("Devices").click());
		const select = await vi.waitFor(() => {
			const match = document.querySelector<HTMLSelectElement>(".legacy-team-device-select");
			if (!match) throw new Error("identity select missing");
			return match;
		});
		const choose = (value: string) =>
			act(() => {
				select.value = value;
				select.dispatchEvent(new Event("change", { bubbles: true }));
			});
		choose("new-person");
		act(() => {
			const input = document.querySelector<HTMLInputElement>(".legacy-team-device-new-person");
			if (!input) throw new Error("name field missing");
			input.value = "Alex";
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		act(() => button("Save assignment").click());
		await vi.waitFor(() =>
			expect(document.querySelector(".legacy-team-device-row")?.textContent).toContain(
				"Someone with that name is already listed.",
			),
		);
		if (identityRef) choose(identityRef);
		return { finish };
	}

	it("finishes after going back to the saved person", async () => {
		// Arrange
		const { finish } = await tryListedNameThenChoose("identity-ref-alex");

		// Act
		act(() => button("Review").click());
		await confirmFinish();
		act(() => button("Finish Team setup").click());

		// Assert
		expect(document.body.textContent).not.toContain("Someone with that name is already listed.");
		await vi.waitFor(() => expect(finish).toHaveBeenCalledOnce());
	});

	it("keeps Finish off and says why while the listed name is still entered", async () => {
		// Arrange
		const { finish } = await tryListedNameThenChoose(null);

		// Act
		act(() => button("Review").click());
		await confirmFinish();
		const finishButton = button("Finish Team setup");
		act(() => finishButton.click());

		// Assert
		expect(finishButton.getAttribute("aria-disabled")).toBe("true");
		const reason = document.getElementById(
			finishButton.getAttribute("aria-describedby")?.split(" ").at(-1) ?? "",
		);
		expect(reason?.textContent).toContain("Someone with that name is already listed.");
		expect(finish).not.toHaveBeenCalled();
	});
});

describe("Team setup on a device without the admin secret", () => {
	it("explains that another device has to finish setup", async () => {
		// Arrange
		setup(vi.fn().mockResolvedValue(detail({ conflictState: "team_setup_admin_required" })));

		// Act
		await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());

		// Assert
		expect(document.querySelector('[role="alert"]')?.textContent).toContain(
			"Only a device that holds the coordinator admin secret can set up this Team. Nothing changed. Finish setting it up on that device.",
		);
		expect(document.body.textContent).not.toContain("team_setup_admin_required");
	});
});

describe("Team recovery in the Team setup dialog", () => {
	it("offers to recover a Team that was turned off, beside the recovery details", async () => {
		// Arrange: the summary names the Team an admin device can recover for this setup.
		const candidate = {
			candidateRef: "opaque-candidate",
			displayName: "Engineering",
			status: "stale" as const,
			deviceCount: 1,
			projectCount: 0,
			unresolvedDeviceCount: 0,
			unresolvedProjectCount: 0,
			recoverableTeamId: "team-1",
		};
		const recovery = {
			loadSummary: vi.fn().mockResolvedValue({ version: 1, candidates: [candidate] }),
			preview: vi.fn(),
			commit: vi.fn(),
		};
		setup({
			loadDetail: vi
				.fn()
				.mockResolvedValue(detail({ conflictState: "team_setup_completion_conflict" })),
			recovery,
		});

		const review = await vi.waitFor(() => button("Review recovery"));

		expect(document.getElementById("legacy-team-setup-global-error")?.contains(review)).toBe(true);
		expect(recovery.preview).not.toHaveBeenCalled();
	});

	it("offers the recovery after Retry when the first look for a Team to recover failed", async () => {
		// Arrange: the setup cannot be loaded, and the first summary read fails too.
		const candidate = {
			candidateRef: "opaque-candidate",
			displayName: "Engineering",
			status: "stale" as const,
			deviceCount: 1,
			projectCount: 0,
			unresolvedDeviceCount: 0,
			unresolvedProjectCount: 0,
			recoverableTeamId: "team-1",
		};
		// The summary cannot be read until the connection is back.
		let online = false;
		const recovery = {
			loadSummary: vi.fn(async () => {
				if (!online) throw new Error("offline");
				return { version: 1 as const, candidates: [candidate] };
			}),
			preview: vi.fn(),
			commit: vi.fn(),
		};
		setup({
			loadDetail: vi
				.fn()
				.mockResolvedValue(detail({ conflictState: "team_setup_completion_conflict" })),
			recovery,
		});
		await vi.waitFor(() =>
			expect(document.getElementById("legacy-team-setup-retry")).not.toBeNull(),
		);
		await act(async () => undefined);
		expect(document.getElementById("team-recovery-panel")).toBeNull();
		online = true;
		const readsBeforeRetry = recovery.loadSummary.mock.calls.length;

		act(() => document.getElementById("legacy-team-setup-retry")?.click());

		await vi.waitFor(() => button("Review recovery"));
		expect(recovery.loadSummary.mock.calls.length).toBeGreaterThan(readsBeforeRetry);
	});

	it("offers the recovery for a setup that loads while its Team is on hold", async () => {
		// Arrange: the setup reads as completed, and the summary lists it for another recovery.
		const candidate = {
			candidateRef: "opaque-candidate",
			displayName: "Engineering",
			status: "stale" as const,
			deviceCount: 1,
			projectCount: 0,
			unresolvedDeviceCount: 0,
			unresolvedProjectCount: 0,
			blockingError: "team_setup_completion_unavailable" as const,
			blockingReason: "team_recovery_unconfirmed" as const,
			recoverableTeamId: "team-1",
		};
		const recovery = {
			loadSummary: vi.fn().mockResolvedValue({ version: 1, candidates: [candidate] }),
			preview: vi.fn(),
			commit: vi.fn(),
		};
		setup({ loadDetail: vi.fn().mockResolvedValue(detail()), recovery });

		await vi.waitFor(() => button("Review recovery"));

		expect(document.getElementById("legacy-team-setup-global-error")).toBeNull();
		expect(document.getElementById("team-recovery-panel")?.textContent).toContain(
			"could not be confirmed",
		);
	});

	it("adds nothing to a setup whose Team needs no recovery", async () => {
		const recovery = {
			loadSummary: vi.fn().mockResolvedValue({ version: 1, candidates: [] }),
			preview: vi.fn(),
			commit: vi.fn(),
		};
		setup({ loadDetail: vi.fn().mockResolvedValue(detail()), recovery });

		await vi.waitFor(() => expect(recovery.loadSummary).toHaveBeenCalled());
		await act(async () => undefined);

		expect(document.getElementById("team-recovery-panel")).toBeNull();
	});
});
