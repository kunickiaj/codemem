import type { ComponentChildren } from "preact";
import { useEffect, useId, useMemo, useState } from "preact/hooks";
import { DialogCloseButton } from "../components/primitives/dialog-close-button";
import { RadixDialog } from "../components/primitives/radix-dialog";
import {
	commitSpaceAccess,
	type DeviceLabel,
	loadSpaceAccess,
	type ManagedSpace,
	previewSpaceAccess,
	type SpaceAccess,
	type SpaceAccessCommit,
	type SpaceAccessEdit,
	SpaceAccessError,
	type SpaceAccessPreview,
} from "../lib/api/space-access";

interface Choices {
	space: SpaceAccess;
	selected: ReadonlySet<string>;
	/** Devices with an outdated entry, which is to be removed. */
	removed: ReadonlySet<string>;
}

type Step =
	| { name: "loading" }
	| ({ name: "choose" } & Choices)
	| ({ name: "review"; preview: SpaceAccessPreview } & Choices)
	| { name: "saved" }
	| { name: "failed"; message: string; projects?: readonly string[] };

type Device = SpaceAccess["devices"][number];
type Choose = Extract<Step, { name: "choose" }>;
type Review = Extract<Step, { name: "review" }>;

const messageFor = (error: unknown) =>
	error instanceof SpaceAccessError
		? error.message
		: "Couldn't finish the request. Reload the page to see who has access now.";

/** The calls behind the steps. It has to keep its identity, or the steps start again. */
export interface AccessCalls {
	load(signal: AbortSignal): Promise<SpaceAccess>;
	preview(edit: SpaceAccessEdit): Promise<SpaceAccessPreview>;
	commit(change: SpaceAccessCommit): Promise<void>;
}

const failed = (error: unknown): Step => ({
	name: "failed",
	message: messageFor(error),
	projects: error instanceof SpaceAccessError ? error.projects : undefined,
});

export function useSpaceAccess(calls: AccessCalls, onSaved: () => void) {
	const [step, setStep] = useState<Step>({ name: "loading" });
	const [busy, setBusy] = useState(false);
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		const read = new AbortController();
		setStep({ name: "loading" });
		void calls.load(read.signal).then(
			(space) => {
				if (read.signal.aborted) return;
				const chosen = space.devices.filter((device) => device.selected);
				const selected = new Set(chosen.map((device) => device.deviceId));
				setStep({ name: "choose", space, selected, removed: new Set() });
			},
			(error) => {
				if (!read.signal.aborted) setStep(failed(error));
			},
		);
		return () => read.abort();
	}, [calls, attempt]);

	const run = async (work: () => Promise<Step>) => {
		setBusy(true);
		try {
			setStep(await work());
		} catch (error) {
			setStep(failed(error));
		} finally {
			setBusy(false);
		}
	};
	const editOf = ({ space, selected, removed }: Choose | Review) => ({
		revision: space.revision,
		inventory: space.inventory,
		deviceIds: [...selected],
		removeOldEntries: [...removed].filter((deviceId) => !selected.has(deviceId)),
	});
	return {
		step,
		setStep,
		busy,
		reload: () => setAttempt((previous) => previous + 1),
		review: (choose: Choose) =>
			run(async () => {
				const preview = await calls.preview(editOf(choose));
				return { ...choose, name: "review", preview };
			}),
		save: (review: Review, adminDevicesUpgraded: boolean) =>
			run(async () => {
				const { digest, projectsDigest } = review.preview;
				const reviewed = { digest, projectsDigest, adminDevicesUpgraded };
				await calls.commit({ ...editOf(review), ...reviewed });
				onSaved();
				return { name: "saved" };
			}),
	};
}

type Flow = ReturnType<typeof useSpaceAccess>;

function toggled(ids: ReadonlySet<string>, id: string): Set<string> {
	const next = new Set(ids);
	if (!next.delete(id)) next.add(id);
	return next;
}

function Label({ device }: { device: DeviceLabel }) {
	// The ID is an element of its own, which a name can't imitate.
	return (
		<>
			<span>{device.name}</span>
			<code className="small">{device.shortId}</code>
		</>
	);
}

/** Its entry is for a key or an ownership record that it no longer has. */
const isOutdated = ({ keyChanged, ownershipChanged }: Device) => keyChanged || ownershipChanged;

function DeviceChoice({ step, flow, device }: { step: Choose; flow: Flow; device: Device }) {
	const selected = step.selected.has(device.deviceId);
	const { deviceId } = device;
	return (
		<div>
			<label className="space-access-device">
				<input
					checked={selected}
					onChange={() => flow.setStep({ ...step, selected: toggled(step.selected, deviceId) })}
					type="checkbox"
				/>
				<Label device={device} />
				{device.thisDevice ? <span className="small">This device</span> : null}
				{device.hasAccess ? <span className="small">Has access</span> : null}
				{device.enabled ? null : <span className="small">Turned off</span>}
			</label>
			{device.keyChanged ? (
				<p className="small">Key changed. Select the device to give the new key access.</p>
			) : null}
			{device.ownershipChanged ? (
				<p className="small">Ownership record changed. Select the device to renew its access.</p>
			) : null}
			{isOutdated(device) && !selected ? (
				<label className="space-access-device">
					<input
						checked={step.removed.has(deviceId)}
						onChange={() => flow.setStep({ ...step, removed: toggled(step.removed, deviceId) })}
						type="checkbox"
					/>
					<span>Remove the old entry</span>
				</label>
			) : null}
		</div>
	);
}

function ChooseDevices({ step, flow }: { step: Choose; flow: Flow }) {
	const kept = step.space.personAndTeamEntries;
	const undecided = step.space.devices.some(
		(device) =>
			isOutdated(device) &&
			!step.selected.has(device.deviceId) &&
			!step.removed.has(device.deviceId),
	);
	return (
		<>
			<fieldset disabled={flow.busy}>
				<legend>Devices with access</legend>
				{step.space.devices.map((device) => (
					<DeviceChoice device={device} flow={flow} key={device.deviceId} step={step} />
				))}
			</fieldset>
			{kept > 0 ? (
				<p className="small">Access given to people or Teams isn't changed here.</p>
			) : null}
			<button
				className="settings-button"
				disabled={flow.busy || undecided}
				onClick={() => void flow.review(step)}
				type="button"
			>
				{flow.busy ? "Reviewing…" : "Review changes"}
			</button>
		</>
	);
}

interface NamesProps {
	title: string;
	note?: string;
	devices: readonly DeviceLabel[];
}

function Names({ title, note, devices }: NamesProps) {
	if (devices.length === 0) return null;
	return (
		<div>
			<strong>{title}</strong>
			{note ? <p className="small">{note}</p> : null}
			<ul>
				{devices.map((device) => (
					<li className="space-access-device" key={device.shortId}>
						<Label device={device} />
					</li>
				))}
			</ul>
		</div>
	);
}

/** What can't be seen in a name, or looks like a plain space. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|(?! )\p{Zs}/gu;

const escaped = (character: string) =>
	Array.from(
		{ length: character.length },
		(_, at) => `\\u${character.charCodeAt(at).toString(16).padStart(4, "0")}`,
	).join("");

/** A name in quotes, with escapes, so that two names never read alike for hidden characters. */
const quoted = (name: string) => JSON.stringify(name).replace(UNSEEN, escaped);

export function FiledProjects({ projects }: { projects: readonly string[] | null }) {
	if (projects === null)
		return (
			<p className="small">
				This coordinator is older, so the Projects filed in this Space weren't checked. Update the
				coordinator to check them.
			</p>
		);
	if (projects.length === 0) return <p>No Projects are filed in this Space.</p>;
	return (
		<div>
			<strong>Projects filed in this Space</strong>
			<ul>
				{projects.map((name) => (
					<li key={name}>
						<code className="space-access-project">{quoted(name)}</code>
					</li>
				))}
			</ul>
		</div>
	);
}

function ReviewChanges({ step, flow }: { step: Review; flow: Flow }) {
	const { preview } = step;
	const [upgraded, setUpgraded] = useState(false);
	const { gains, loses, losesForNow } = preview;
	const unchanged = gains.length + loses.length + losesForNow.length === 0;
	const unconfirmed = preview.needsUpgradeConfirmation && !upgraded;
	const refused = preview.refusedHere.length > 0;
	return (
		<>
			{unchanged ? <p>No device gains or loses access.</p> : null}
			<Names devices={preview.refusedHere} title="This device refuses to give access to" />
			{refused ? <p className="small">Go back and clear those devices to save.</p> : null}
			<Names devices={preview.gains} title="Gains access" />
			<Names
				devices={preview.loses}
				note="Adding one of these again won't give it access back."
				title="Loses access for good"
			/>
			<Names
				devices={preview.losesForNow}
				note="A Team left these out or hasn't reviewed them. Adding one again won't give it access back. An admin can change that in the Team and then run codemem coordinator domain give-back, until this Space's access is edited again."
				title="Loses access because of a Team"
			/>
			<Names
				devices={preview.becomesPermanent}
				note="These lost access earlier. After you save, nobody can give it back."
				title="Can't get this Space back after saving"
			/>
			<Names devices={preview.deniedForGood} title="Can't be given access to this Space again" />
			<Names devices={preview.withoutAccess} title="Still won't have access" />
			<Names devices={preview.staysRemoved} title="Removed earlier, and still without access" />
			<FiledProjects projects={preview.projects} />
			{preview.checkedHere ? null : (
				<p className="small">
					This device has no sharing records, so it can't check these devices against them.
				</p>
			)}
			{preview.warnings.map((warning) => (
				<p className="small" key={warning}>
					{warning}
				</p>
			))}
			{preview.needsUpgradeConfirmation ? (
				<label className="space-access-device">
					<input checked={upgraded} onChange={() => setUpgraded(!upgraded)} type="checkbox" />
					<span>Every admin device has been updated</span>
				</label>
			) : null}
			<div className="peer-actions">
				<button
					className="settings-button"
					disabled={flow.busy}
					onClick={() => flow.setStep({ ...step, name: "choose" })}
					type="button"
				>
					Back
				</button>
				<button
					className="settings-button"
					disabled={flow.busy || unconfirmed || refused}
					onClick={() => void flow.save(step, upgraded)}
					type="button"
				>
					{flow.busy ? "Saving…" : "Save access"}
				</button>
			</div>
		</>
	);
}

export function AccessSteps({ flow }: { flow: Flow }): ComponentChildren {
	const { step } = flow;
	switch (step.name) {
		case "loading":
			return <p role="status">Loading devices…</p>;
		case "choose":
			return <ChooseDevices flow={flow} step={step} />;
		case "review":
			return <ReviewChanges flow={flow} step={step} />;
		case "saved":
			return <p role="status">Access saved.</p>;
		case "failed":
			return (
				<>
					<p role="alert">{step.message}</p>
					{step.projects ? <FiledProjects projects={step.projects} /> : null}
					<button className="settings-button" onClick={flow.reload} type="button">
						Start again
					</button>
				</>
			);
	}
}

export function SpaceAccessDialog({
	target,
	note,
	onClose,
	onSaved,
}: {
	target: ManagedSpace;
	/** Shown above the devices. */
	note?: ComponentChildren;
	onClose: () => void;
	onSaved: () => void;
}) {
	const calls = useMemo<AccessCalls>(
		() => ({
			load: (signal) => loadSpaceAccess(target, signal),
			preview: (edit) => previewSpaceAccess(target, edit),
			commit: (change) => commitSpaceAccess(target, change),
		}),
		[target],
	);
	const flow = useSpaceAccess(calls, onSaved);
	const titleId = useId();
	const close = () => {
		// A save in progress is waited for, so that its result is seen.
		if (!flow.busy) onClose();
	};
	return (
		<RadixDialog
			ariaLabelledby={titleId}
			contentClassName="modal"
			contentId="spaceAccessDialog"
			onOpenChange={(open) => {
				if (!open) close();
			}}
			open
			overlayClassName="modal-backdrop"
			overlayId="spaceAccessDialogBackdrop"
		>
			<div className="modal-card sync-dialog-card">
				<div className="modal-header">
					<h2 id={titleId}>Access to {target.name}</h2>
					<DialogCloseButton ariaLabel="Close" disabled={flow.busy} onClick={close} />
				</div>
				<div aria-busy={flow.busy} className="modal-body">
					{note}
					<AccessSteps flow={flow} />
				</div>
			</div>
		</RadixDialog>
	);
}
