import { useEffect, useRef, useState } from "preact/hooks";
import {
	type ChosenCopy,
	type ComparedCopies,
	type CopyWithAnswer,
	loadCopies,
	showCopy,
	useCopy as storeChoice,
} from "../../lib/api/copy-choice";

export interface CopyChoiceApi {
	load: typeof loadCopies;
	use: typeof storeChoice;
	show: typeof showCopy;
}

export const copyChoiceApi: CopyChoiceApi = { load: loadCopies, use: storeChoice, show: showCopy };

/** A copy with the number that this dialog gives it. */
export type NumberedCopy = CopyWithAnswer & { name: string };

export type ChoiceStep =
	| { name: "loading" }
	| { name: "failed"; message: string }
	| { name: "nothing" }
	| { name: "pick" | "texts"; compared: ComparedCopies; copies: NumberedCopy[] }
	| {
			name: "chosen";
			keep: NumberedCopy;
			/** The copies that can be shown again. */
			setAside: NumberedCopy[];
			readsAgain: boolean;
			shown: { copy: NumberedCopy; newer: NumberedCopy | null } | null;
	  };

const messageOf = (error: unknown, fallback: string) =>
	error instanceof Error && error.message ? error.message : fallback;

function firstStep(compared: ComparedCopies | null): ChoiceStep {
	if (!compared) return { name: "nothing" };
	const copies = compared.copies.map((copy, index) => ({ ...copy, name: `Copy ${index + 1}` }));
	return { name: "pick", compared, copies };
}

function chosenStep(
	copies: readonly NumberedCopy[],
	keep: NumberedCopy,
	{ set_aside, reads_again }: ChosenCopy,
): ChoiceStep {
	// A forgotten copy has nothing to show again.
	const setAside = copies.filter(({ id, text }) => text !== null && set_aside.includes(id));
	return { name: "chosen", keep, setAside, readsAgain: reads_again, shown: null };
}

async function readStep(api: CopyChoiceApi, memoryId: number): Promise<ChoiceStep> {
	try {
		return firstStep(await api.load(memoryId));
	} catch (error) {
		return { name: "failed", message: messageOf(error, "Could not load the copies.") };
	}
}

/** Loads the copies, stores the choice, and takes it back. `onStored` runs after every change. */
export function useCopyChoice(memoryId: number, api: CopyChoiceApi, onStored: () => void) {
	const [step, setStep] = useState<ChoiceStep>({ name: "loading" });
	const [selectedId, setSelectedId] = useState<number | null>(null);
	const [alert, setAlert] = useState("");
	const [busy, setBusy] = useState(false);
	const isOpen = useRef(true);

	async function load() {
		const next = await readStep(api, memoryId);
		if (isOpen.current) setStep(next);
	}
	useEffect(() => {
		isOpen.current = true;
		void load();
		return () => {
			isOpen.current = false;
		};
		// One dialog is opened for one memory.
	}, []);

	async function run(change: () => Promise<ChoiceStep>, onFailure: () => Promise<void>) {
		if (busy) return;
		setBusy(true);
		setAlert("");
		try {
			const next = await change();
			onStored();
			if (isOpen.current) setStep(next);
		} catch (error) {
			if (!isOpen.current) return;
			setAlert(messageOf(error, "Nothing was stored. Try again."));
			setBusy(false);
			await onFailure();
		} finally {
			setBusy(false);
		}
	}

	const use = (compared: ComparedCopies, copies: NumberedCopy[], keep: NumberedCopy) =>
		run(
			async () => chosenStep(copies, keep, await api.use(keep.id, compared.shown)),
			async () => {
				// The answer can be lost after the choice was stored.
				onStored();
				setSelectedId(null);
				await load();
			},
		);

	const show = (from: Extract<ChoiceStep, { name: "chosen" }>, copy: NumberedCopy) =>
		run(
			async () => {
				const { newer_copy } = await api.show(copy.id);
				const newer = [from.keep, ...from.setAside].find(({ id }) => id === newer_copy) ?? null;
				const setAside = from.setAside.filter(({ id }) => id !== copy.id);
				return { ...from, setAside, shown: { copy, newer } };
			},
			async () => {},
		);

	const goTo = (next: ChoiceStep) => {
		setAlert("");
		setStep(next);
	};
	const retry = () => {
		goTo({ name: "loading" });
		void load();
	};
	return { step, selectedId, select: setSelectedId, alert, busy, use, show, goTo, retry };
}
