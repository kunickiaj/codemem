import { render } from "preact";
import { AccountRequestError } from "../lib/api/account";
import {
	type ComparisonRating,
	type Decision,
	decideLesson,
	type LearningDecisionRequest,
	type LearningDetail,
	type LearningPage,
	type LearningRequest,
	learningDetail,
	learningPage,
	rateComparison,
} from "../lib/api/learning";
import { loadProjectScopeInventory } from "../lib/api/sync";
import { createReadDeadline, isReadTimeout, waitForAbort } from "../lib/read-request";
import { ShadowConsent, transferableClaim } from "./learning-consent";
import { LearningPlaceholder, LoadingStatus } from "./learning-loading";
import { PassageCorrections } from "./learning-passages";
import { LearningPreferenceControls } from "./learning-preferences";
import { LearningProjects, learningActivity } from "./learning-projects";
import { Replacement } from "./learning-replacement";
import { SourceConfirmation } from "./learning-source";
import { StandingInstructions } from "./learning-standing";
import { TrainingControls } from "./learning-training";
import { LearningDetailView, LearningQueue } from "./learning-view";

type Decide = LearningDecisionRequest;
type Detail = Extract<LearningRequest["operation"], { kind: "detail" | "preview" }>;
type Request = ReturnType<typeof createReadDeadline>;
const STALE = "The evidence changed or is no longer available. Review the current queue.";

async function reviewProjects(signal: AbortSignal) {
	const projects = new Map<string, string>();
	for (let offset = 0; ; ) {
		const page = await loadProjectScopeInventory({ limit: 250, offset, signal });
		for (const {
			repository_identity: identity,
			display_project: label,
			read_only,
		} of page.projects) {
			if (!read_only && typeof identity === "string" && identity.trim())
				projects.set(identity, label);
		}
		if (!page.has_more) return projects;
		if (!Number.isSafeInteger(page.limit) || page.limit < 1)
			throw new Error("Invalid project page");
		offset += page.limit;
	}
}

const LOAD_ERROR = "Could not load project lessons.";
function failure(error: unknown, pending: Decide | null, fallback = LOAD_ERROR) {
	const status = error instanceof AccountRequestError ? error.status : 0;
	if (status === 409) return { message: STALE, pending: null, stale: true };
	if (status === 401 || status === 403 || status === 404)
		return {
			message: "Learning is available only in the local viewer with account access.",
			pending: null,
		};
	if (pending && (!status || status >= 500))
		return {
			message: "Could not confirm the decision. Retry to check whether it was saved.",
			pending,
		};
	if (pending)
		return {
			message: "The decision was rejected. Refresh and review the lesson again.",
			pending: null,
		};
	return { message: fallback, pending: null };
}

class LearningTab {
	private projects = new Map<string, string>();
	private activity: Set<string> | null = new Set();
	private repository = "";
	private page: LearningPage | null = null;
	private pageAfter?: string;
	private queueOrigin: { displayRevision: string; after?: string } | null = null;
	private detail: LearningDetail | null = null;
	private pending: Decide | null = null;
	private active: Request | null = null;
	private polling: Request | null = null;
	private message = "";
	private confirmingPassage: {
		owner: string;
		binding: string;
		repository: string;
		memoryId: number;
	} | null = null;
	private interruptedPassages = new Map<string, Map<string, Set<number>>>();
	private passageOwnerCheckFailed = false;
	private confirmingSource = false;
	private onSourceConfirmationChange = (pending: boolean) => {
		this.confirmingSource = pending;
	};
	private onConfirmationChange = (memoryId: number | null) => {
		const { noticeOwner: owner, ownerBinding: binding } = this.preferences;
		this.confirmingPassage =
			memoryId !== null && owner && binding
				? { owner, binding, repository: this.repository, memoryId }
				: null;
	};
	private onPassagePreview = (memoryId: number) => {
		const owner = this.preferences.noticeOwner;
		if (!owner) return;
		const projects = this.interruptedPassages.get(owner);
		const memories = projects?.get(this.repository);
		if (!projects || !memories?.delete(memoryId) || memories.size) return;
		projects.delete(this.repository);
		if (!projects.size) this.interruptedPassages.delete(owner);
		this.paint({ focusDetail: false });
	};
	private preferences = new LearningPreferenceControls(() => {
		if (this.preferences.ownerBinding) this.passageOwnerCheckFailed = false;
		else if (this.confirmingPassage) this.passageOwnerCheckFailed = true;
		if (!this.preferences.ownerBinding && this.confirmingSource) {
			this.message = "Evidence may have been saved. Refresh Learning to check the current owner.";
		}
		this.paint({ focusDetail: false });
	});

	constructor(private mount: HTMLElement) {}

	private passageNotices() {
		const owner = this.preferences.noticeOwner;
		if (!owner) {
			if (!this.passageOwnerCheckFailed) return null;
			return (
				<p role="status">
					The passage change may have been saved. Refresh Learning and preview it again before
					retrying.
				</p>
			);
		}
		return Array.from(this.interruptedPassages.get(owner)?.keys() ?? [], (repository) => (
			<p key={repository} role="status">
				The passage change may have been saved. Project: {repository}. Preview the change in that
				project before trying again.
			</p>
		));
	}

	private passages() {
		const owner = this.preferences.ownerBinding;
		if (!this.repository || !owner || this.detail) return null;
		return (
			<details className="learning-panel" key={`advanced:${owner}:${this.repository}`}>
				<summary>Advanced evidence and replay tools</summary>
				<p className="learning-hint">
					Manual evidence confirmation and local replay are separate from proposal ratings. Neither
					changes live recall.
				</p>
				<PassageCorrections
					key={`change:${owner}:${this.repository}`}
					repository={this.repository}
					onConfirmationChange={this.onConfirmationChange}
					onPreview={this.onPassagePreview}
				/>
				<SourceConfirmation
					key={`source:${owner}:${this.repository}`}
					repository={this.repository}
					onConfirmationChange={this.onSourceConfirmationChange}
				/>
			</details>
		);
	}

	private recordPassageInterruption() {
		// Capture only the scope before unmount cancels the request and clears the pending flag.
		const change = this.confirmingPassage;
		if (!change) return;
		if (
			change.binding === this.preferences.ownerBinding &&
			change.repository === this.repository &&
			!this.detail
		)
			return;
		const projects = this.interruptedPassages.get(change.owner) ?? new Map<string, Set<number>>();
		const memories = projects.get(change.repository) ?? new Set<number>();
		memories.add(change.memoryId);
		projects.set(change.repository, memories);
		this.interruptedPassages.set(change.owner, projects);
	}

	private settings() {
		if (this.preferences.loading) {
			const height = this.mount.querySelector<HTMLElement>(".learning-settings")?.offsetHeight;
			return (
				<div style={{ height: height || undefined, overflow: "hidden" }}>
					<LearningPlaceholder rows={4} />
				</div>
			);
		}
		return (
			<>
				<p className="learning-hint">These settings apply to all your projects on this device.</p>
				{this.preferences.view(() =>
					this.mount.querySelector<HTMLElement>("#learning-settings-heading")?.focus(),
				)}
			</>
		);
	}

	private loadingMessage() {
		if (this.preferences.loading) return "Loading learning settings…";
		if (this.pending) return "Saving decision…";
		return this.repository ? "Loading lessons…" : "Loading projects…";
	}

	private projectControls(loading: boolean) {
		const { active } = this;
		const initialProjects = !!active && !this.projects.size;
		return (
			<>
				<div className="learning-setting-row learning-toolbar">
					<h3 id="learning-lessons-heading" tabIndex={-1}>
						Project lessons
					</h3>
					<button
						type="button"
						className="settings-button learning-refresh"
						aria-busy={loading}
						aria-disabled={loading}
						onClick={() => {
							if (!loading) void this.refresh();
						}}
					>
						Refresh Learning
					</button>
				</div>
				{initialProjects ? (
					<LearningPlaceholder />
				) : (
					<LearningProjects
						projects={this.projects}
						active={this.activity}
						selected={this.repository}
						choose={(identity) => {
							this.repository = identity;
							void this.refresh(undefined, "", { reuseActivity: true });
						}}
					/>
				)}
				{active && this.repository && !initialProjects && <LearningPlaceholder />}
				<p role="status" className="learning-hint">
					{!active && this.message}
				</p>
				{!active && this.message === LOAD_ERROR && (
					<button
						type="button"
						className="settings-button"
						onClick={() => {
							this.mount.querySelector<HTMLElement>("#learning-lessons-heading")?.focus();
							void this.loadQueue();
						}}
					>
						Retry lessons
					</button>
				)}
			</>
		);
	}

	private paint({ focusDetail = true } = {}) {
		const { page, detail, pending, active } = this;
		const loading = !!active || this.preferences.loading;
		this.recordPassageInterruption();
		render(
			<section className="card learning-review" aria-labelledby="learning-heading">
				<h2 id="learning-heading" tabIndex={-1}>
					Learning
				</h2>
				{loading && <LoadingStatus message={this.loadingMessage()} />}
				{this.projectControls(loading)}
				{this.passageNotices()}
				{pending && !active && (
					<button
						type="button"
						className="settings-button"
						onClick={() => void this.submit(pending)}
					>
						Retry decision
					</button>
				)}
				{page && (
					<LearningQueue
						page={page}
						comparisonBinding={this.preferences.comparisonBinding}
						rate={(operation) => void this.rate(operation)}
						open={(displayRevision) => {
							this.queueOrigin = { displayRevision, after: this.pageAfter };
							void this.show({ kind: "detail", displayRevision });
						}}
						more={() => void this.loadPage(page.next ?? undefined)}
					/>
				)}
				{detail && (
					<>
						<button
							type="button"
							className="settings-button"
							onClick={() => void this.backToQueue()}
						>
							Back to queue
						</button>
						<LearningDetailView
							detail={detail}
							decide={(decision) => this.decide(decision)}
							preview={() =>
								void this.show({
									kind: "preview",
									displayRevision: detail.displayRevision,
									expectedVersion: detail.state.version,
								})
							}
						/>
						{this.replacement(detail)}
						{this.consent(detail)}
					</>
				)}
				{this.repository && this.preferences.ownerBinding && this.preferences.standingBinding && (
					<StandingInstructions
						key={`standing:${this.preferences.ownerBinding}:${this.preferences.standingBinding}:${this.repository}`}
						repository={this.repository}
						binding={this.preferences.standingBinding}
					/>
				)}
				{this.passages()}
				{this.preferences.ownerBinding && <TrainingControls key={this.preferences.ownerBinding} />}
				<h3 id="learning-settings-heading" tabIndex={-1}>
					Learning settings
				</h3>
				<div className="learning-settings">{this.settings()}</div>
			</section>,
			this.mount,
		);
		if (detail && focusDetail) this.mount.querySelector<HTMLElement>("#learning-detail")?.focus();
	}

	private replacement(detail: LearningDetail) {
		const owner = this.preferences.ownerBinding;
		const [claim] = detail.claims;
		if (
			!owner ||
			detail.channel !== "review" ||
			detail.claims.length !== 1 ||
			!claim?.generatedFromConfirmation ||
			claim.source.origin !== "correction"
		)
			return null;
		const key = JSON.stringify([
			this.repository,
			detail.displayRevision,
			detail.state.version,
			owner,
		]);
		return (
			<details key={key} className="learning-panel">
				<summary>Advanced: replace guidance in local replay</summary>
				<Replacement repository={this.repository} replacement={detail.displayRevision} />
			</details>
		);
	}

	private consent(detail: LearningDetail) {
		const owner = this.preferences.ownerBinding;
		const claim = transferableClaim(detail, this.repository);
		if (!claim || !owner || !this.projects.has(this.repository) || this.projects.size < 2)
			return null;
		return (
			<ShadowConsent
				key={JSON.stringify([
					owner,
					this.repository,
					detail.displayRevision,
					detail.state.version,
					detail.approvalToken,
				])}
				owner={owner}
				from={this.repository}
				projects={this.projects}
				reload={reviewProjects}
				detail={detail}
				claim={claim}
			/>
		);
	}

	private clear() {
		this.active?.abort();
		this.active?.dispose();
		this.polling?.abort();
		this.polling?.dispose();
		this.polling = null;
		this.active = this.page = this.detail = this.pending = null;
		this.message = "";
	}

	private async run(
		work: (signal: AbortSignal) => Promise<void>,
		parent?: AbortSignal,
		fallback?: string,
	) {
		const read = createReadDeadline(undefined, parent);
		const recover = this.message !== STALE;
		this.active = read;
		this.paint();
		try {
			await waitForAbort(work(read.signal), read.signal);
			return this.active === read && !read.signal.aborted;
		} catch (error) {
			if (this.active !== read || parent?.aborted) return false;
			const result = failure(error, this.pending, fallback);
			this.message = result.message;
			this.pending = result.pending;
			if (result.stale && recover) return this.loadQueue(parent, STALE);
			return false;
		} finally {
			read.dispose();
			if (this.active === read) {
				this.active = null;
				this.paint();
			}
		}
	}

	private async rate(operation: ComparisonRating) {
		if (this.active || !this.preferences.comparisonBinding) return;
		const repository = this.repository;
		this.clear();
		const saved = await this.run(
			async (signal) => {
				await rateComparison(repository, operation, signal);
				signal.throwIfAborted();
				await this.list(signal);
				signal.throwIfAborted();
				this.message = operation.rating === "undo" ? "Rating removed." : "Rating saved.";
			},
			undefined,
			"Could not confirm the rating. Refresh to check whether it was saved.",
		);
		if (!saved || this.repository !== repository) return;
		const proposal = this.mount.querySelector<HTMLDetailsElement>(`#comparison-${operation.id}`);
		if (!proposal) return;
		proposal.open = true;
		if (document.activeElement === document.body) proposal.querySelector("summary")?.focus();
	}

	private async list(signal: AbortSignal, after?: string) {
		const page = await learningPage(
			{ repositoryIdentity: this.repository, operation: { kind: "list", after } },
			signal,
		);
		if (!signal.aborted) {
			this.page = page;
			this.pageAfter = after;
		}
	}

	private loadPage(after?: string) {
		this.clear();
		return this.run((signal) => this.list(signal, after));
	}

	private async backToQueue() {
		const origin = this.queueOrigin;
		const heading = this.mount.querySelector<HTMLElement>("#learning-heading");
		heading?.focus();
		// Keep focus on the heading if the originating row disappeared or the user moved on.
		if (!(await this.loadPage(origin?.after)) || !origin || document.activeElement !== heading)
			return;
		const buttons = this.mount.querySelectorAll<HTMLButtonElement>(
			"button[data-learning-revision]",
		);
		Array.from(buttons)
			.find((button) => button.dataset.learningRevision === origin.displayRevision)
			?.focus();
	}

	async refresh(parent?: AbortSignal, notice = "", options = { reuseActivity: false }) {
		this.passageOwnerCheckFailed = false;
		const prefs = this.preferences.refresh(parent, { reset: !options.reuseActivity });
		const [ok] = await Promise.all([this.loadQueue(parent, notice, options), prefs]);
		return ok;
	}

	private loadQueue(
		parent?: AbortSignal,
		notice = "",
		{ reuseActivity } = { reuseActivity: false },
	) {
		this.clear();
		this.queueOrigin = null;
		this.message = notice;
		return this.run(async (signal) => {
			const projects = await reviewProjects(signal);
			const activity = reuseActivity ? this.activity : await learningActivity(projects, signal);
			if (signal.aborted) return;
			this.activity = activity;
			this.projects = projects;
			if (projects.has(this.repository)) await this.list(signal);
			else {
				this.repository = "";
				this.message = projects.size ? "" : "No projects are available.";
			}
		}, parent);
	}

	private async revalidatePage(signal: AbortSignal, parent?: AbortSignal) {
		if (!this.page) return this.loadQueue(parent);
		const projects = await waitForAbort(reviewProjects(signal), signal);
		signal.throwIfAborted();
		if (!projects.has(this.repository)) return this.loadQueue(parent);
		this.projects = projects;
		await waitForAbort(this.list(signal, this.pageAfter), signal);
		signal.throwIfAborted();
		this.paint({ focusDetail: false });
		return true;
	}

	async revalidate(parent?: AbortSignal): Promise<boolean> {
		const [ok] = await Promise.all([
			this.revalidateQueue(parent),
			this.preferences.refresh(parent),
		]);
		return ok;
	}

	private projectsForDetail(detail: LearningDetail, signal: AbortSignal) {
		return transferableClaim(detail, this.repository) ? reviewProjects(signal) : this.projects;
	}

	private async revalidateQueue(parent?: AbortSignal): Promise<boolean> {
		// A poll must never replace a foreground operation or discard its retry payload.
		if (this.active || this.pending || this.polling || parent?.aborted) return true;
		const previous = this.detail;
		const read = createReadDeadline(undefined, parent);
		this.polling = read;
		try {
			if (!previous) return await this.revalidatePage(read.signal, parent);
			const operation = { kind: "detail" as const, displayRevision: previous.displayRevision };
			const [fresh, projects] = await waitForAbort(
				Promise.all([
					learningDetail(this.repository, operation, read.signal),
					this.projectsForDetail(previous, read.signal),
				]),
				read.signal,
			);
			if (this.polling !== read) return false;
			read.signal.throwIfAborted();
			if (
				fresh.state.version !== previous.state.version ||
				fresh.channel !== previous.channel ||
				JSON.stringify(fresh.claims) !== JSON.stringify(previous.claims)
			)
				return this.loadQueue(parent, STALE);
			this.projects = projects;
			this.detail = fresh;
			this.paint({ focusDetail: false });
			return true;
		} catch (error) {
			// A refresh deadline invalidates the displayed evidence. Navigation cancels ownership instead.
			if (this.polling !== read || (parent?.aborted && !isReadTimeout(parent.reason))) return false;
			const result = failure(error, null);
			if (result.stale) return this.loadQueue(parent, STALE);
			this.clear();
			this.message = result.message;
			this.paint({ focusDetail: false });
			return false;
		} finally {
			read.dispose();
			if (this.polling === read) this.polling = null;
		}
	}

	private show(operation: Detail) {
		this.clear();
		return this.run((signal) => this.readDetail(operation, signal));
	}

	private async readDetail(operation: Detail, signal: AbortSignal) {
		const detail = await learningDetail(this.repository, operation, signal);
		if (!signal.aborted) this.detail = detail;
	}

	private decide(decision: Decision) {
		const { detail } = this;
		if (detail?.channel !== "review" || this.active) return;
		const approvalToken = decision.action === "approve" ? detail.approvalToken : undefined;
		if (decision.action === "approve" && !approvalToken) return;
		const requestToken = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
			byte.toString(16).padStart(2, "0"),
		).join("");
		void this.submit({
			kind: "decide",
			decision,
			requestToken,
			displayRevision: detail.displayRevision,
			expectedVersion: detail.state.version,
			approvalToken: approvalToken ?? undefined,
		});
	}

	private submit(operation: Decide) {
		this.clear();
		this.pending = operation;
		return this.run(async (signal) => {
			await decideLesson(this.repository, operation, signal);
			if (signal.aborted) return;
			this.pending = null;
			this.message = "Decision saved.";
			if (operation.decision.action === "correct" || operation.decision.action === "narrow")
				return this.readDetail(
					{ kind: "detail", displayRevision: operation.displayRevision },
					signal,
				);
			await this.list(signal);
		});
	}

	leave() {
		this.clear();
		this.interruptedPassages.clear();
		this.passageOwnerCheckFailed = false;
		this.queueOrigin = null;
		this.preferences.clear();
		this.projects.clear();
		this.activity = new Set();
		this.repository = "";
		render(null, this.mount);
	}
}

export function createLearningTab(mount: HTMLElement) {
	return new LearningTab(mount);
}
