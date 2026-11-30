import { execFile } from "node:child_process";
import { appendFileSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import {
  matchesKeyChord,
  parseKeyChord,
  type ExtensionContext,
  type ExtensionKeyEvent,
  type ExtensionReviewNote,
  type ExtensionReviewSnapshotNote,
  type ExtensionStatusLineControls,
  type ExtensionStatusSpan,
  type HunkExtensionAPI,
} from "hunkdiff/extension";
import {
  CAPTURE_FAILURE_EXIT_CODE,
  REVIEW_ENV,
  type ReviewEvent,
  type ReviewLaunch,
  type ReviewNote,
  type Revision,
  type View,
} from "./contract.js";
import { parseConfig } from "./config.js";
import { excerptFor, newSideLines } from "./excerpt.js";
import { hunkArgs } from "./views.js";

/**
 * The reload Hunk was last asked for, as far as it decides what Hunk mounts next.
 *
 * `None`: nothing is outstanding, so a mount is Hunk remounting what it shows. `Running`: Hunk
 * is loading `view`, so the next mount is that view. `Lost`: a reload of `view` failed, or its
 * registration was torn down, before Hunk reported a mount; Hunk may still mount it later, so no
 * mount has a known view until a reload succeeds again.
 */
type Reload =
  | { readonly _tag: "None" }
  | { readonly _tag: "Running"; readonly view: View }
  | { readonly _tag: "Lost"; readonly view: View };

/**
 * View lifecycle of one review. It records switch intent only: the view Hunk mounted is recorded
 * once, with the changeset it was mounted as (`ChangesetState`).
 *
 * `Switching` means a reconciler is reloading Hunk; it is also the single-slot inbox for newer
 * requests, so a newer request supersedes the in-flight reload instead of queueing behind it.
 * `Switching` always belongs to a `Running` registration: one torn down mid-reload leaves the
 * switch pending, and the registration that replaces it resumes the reconciler. `Reviewing` runs
 * no reconciler; its reload is `None` or `Lost`. `Failed` is terminal capture failure: the
 * journal must not be submitted and no view may be requested anymore.
 */
type ReviewState =
  | { readonly _tag: "Reviewing"; readonly reload: Exclude<Reload, { readonly _tag: "Running" }> }
  | {
      readonly _tag: "Switching";
      readonly reload: Reload;
      /** Latest requested view; a newer request replaces it, nothing queues. */
      readonly requested: View;
    }
  | { readonly _tag: "Failed"; readonly message: string };

/** One view request either starts a reconciler, feeds the running one, or changes nothing. */
type SwitchRequest =
  | { readonly _tag: "Started"; readonly state: ReviewState }
  | { readonly _tag: "Queued"; readonly state: ReviewState }
  | { readonly _tag: "Ignored" };

/**
 * The view a changeset was mounted as. Hunk reports no view with `changeset_loaded`, so it comes
 * from the reload that produced the mount (see `mountOf`). `Unconfirmed` is a mount that may be
 * either the view Hunk showed or the view a lost reload asked for (`reload`).
 */
type Mount =
  | { readonly _tag: "Known"; readonly view: View }
  | { readonly _tag: "Unconfirmed"; readonly reload: View };

/**
 * Registration lifecycle of this extension instance inside Hunk's registry. Only a `Running`
 * registration writes journal events, records notes, or switches views. `Stopped` is terminal:
 * every handler this registration registered becomes a no-op and its in-flight CLI work is
 * cancelled, so a registry replacement starts from a registration that cannot act again.
 */
type BridgeState =
  | { readonly _tag: "Registered" }
  | { readonly _tag: "Running" }
  | { readonly _tag: "Stopped" };

/**
 * Navigation model of a review, fixed at launch. A history-selected (`log`) review is a dead
 * end: Hunk opened the reviewer on a past range, so diff/show would misdescribe what is loaded,
 * and the log key is the way back to the host. Diff and show reviews switch between both.
 */
type Navigation = { readonly _tag: "History" } | { readonly _tag: "SwitchableViews" };

/** The Hunk session owned by this process; resolved once, then reused by every reload. */
type SessionState = { readonly _tag: "Unknown" } | { readonly _tag: "Owned"; readonly id: string };

/** One file of the mounted changeset: its exact patch, and its path in the reviewed revision. */
interface ReviewedFile {
  readonly patch: string;
  readonly previousPath?: string;
}

/**
 * Changeset lifecycle. Nothing can be captured before Hunk mounts one: a saved note needs the
 * revision it was saved against and the patch its excerpt is cut from. One transition replaces
 * the whole table, so a revision can never disagree with the files it describes, nor with the
 * view the changeset was mounted as.
 *
 * `Reading` is the mounted changeset whose revision git is still resolving. Hunk mounts and
 * paints it immediately, so a note can be saved before the revision lands; such a save waits for
 * this exact resolution rather than reading a revision this changeset does not have. The mount
 * and Hunk's title are what the revision was derived from, so remounting the same changeset
 * reuses its revision instead of querying git again.
 */
type ChangesetState =
  | { readonly _tag: "Absent" }
  | {
      readonly _tag: "Present";
      readonly mount: Mount;
      readonly title: string;
      readonly revision: Revision;
      readonly files: ReadonlyMap<string, ReviewedFile>;
    }
  | {
      readonly _tag: "Reading";
      readonly mount: Mount;
      readonly title: string;
      readonly revision: Promise<Revision>;
      readonly files: ReadonlyMap<string, ReviewedFile>;
    };

/** The evidence a note freezes at its first save; later edits replace the body only. */
interface FrozenNote {
  readonly view: View;
  readonly revision: Revision;
  readonly previousPath?: string;
  readonly excerpt?: string;
}

/**
 * Note lifecycle. Hunk reports a note's public path through note_created/note_edited before
 * note_changed commits it, so a note is either `Located` (path known, not journaled yet) or
 * `Saved` (journaled, its evidence frozen). A removal drops the record.
 */
type NoteState =
  | { readonly _tag: "Located"; readonly fileId: string; readonly path: string }
  | {
      readonly _tag: "Saved";
      /** Latest public path Hunk reported; a newer report wins over the journaled one. */
      readonly fileId: string;
      readonly path: string;
      readonly frozen: FrozenNote;
    };

interface Review {
  readonly launch: ReviewLaunch;
  state: ReviewState;
  session: SessionState;
  changeset: ChangesetState;
  /** noteId → capture record, so a location and its journal entry cannot diverge. */
  readonly notes: Map<string, NoteState>;
  /**
   * Batch comments only, mirroring what the host queues: `unsent` holds every note changed since
   * the last `Send` (a deletion stays only if the agent had the note), `sent` every note a batch
   * already gave the agent.
   */
  readonly batch: { readonly unsent: Set<string>; readonly sent: Set<string> };
}

/** The one control multiplexer mode paints from; a context without it is skipped silently. */
interface StatusLineHost {
  readonly statusLine?: ExtensionStatusLineControls;
}

/**
 * Working-tree watch of multiplexer mode. `Off` is before startup decides, in a registration
 * that never watches, and after shutdown. `Watching` holds the watcher and the pending write
 * burst, if any. `Unwatchable` is a tree that cannot be watched or whose watcher failed: the item
 * keeps what it last reported until the next changeset, and nothing reports a change again.
 * `filesChanged` is true while the working tree changed after the mounted changeset was read.
 */
type WorkingTree =
  | { readonly _tag: "Off" }
  | {
      readonly _tag: "Watching";
      readonly watcher: FSWatcher;
      readonly filesChanged: boolean;
      readonly burst?: NodeJS.Timeout;
    }
  | { readonly _tag: "Unwatchable"; readonly filesChanged: boolean };

/**
 * Multiplexer-mode status: the one item reporting what the agent has received, plus whether the
 * working tree moved since Hunk mounted its changeset. Static mode never fills it.
 */
interface LiveStatus {
  /** Last context that can paint the status row; the watcher callback receives no context. */
  host?: StatusLineHost;
  tree: WorkingTree;
}

// Hunk imports the same module when replacing its extension registry. Keep review
// ownership here, not in a factory instance that shutdown/startup will replace.
// One Hunk child owns exactly one host-created journal; nothing survives its exit.
let ownedReview: Review | undefined;

/** Status item id multiplexer mode keeps for the whole session; Hunk scopes it per extension. */
const LIVE_STATUS_ID = "live";

/** One write burst is one change: editors emit several events for one save. */
const WORKING_TREE_DEBOUNCE_MS = 300;

/** Saved comments the journal holds right now: one Upsert per note, minus its Remove. */
function sentCount(review: Review): number {
  let sent = 0;
  for (const state of review.notes.values()) if (state._tag === "Saved") sent += 1;
  return sent;
}

/** Saved comments a batch has already given the agent. */
function batchSentCount(review: Review): number {
  let sent = 0;
  for (const [id, state] of review.notes)
    if (state._tag === "Saved" && review.batch.sent.has(id)) sent += 1;
  return sent;
}

/** Record one saved change in the batch mirror, after its journal write. */
function queueChange(review: Review, id: string, removed: boolean): void {
  const { unsent, sent } = review.batch;
  // A note the agent never received, deleted before its batch, leaves nothing to send.
  if (removed && !sent.has(id)) unsent.delete(id);
  else unsent.add(id);
}

/** The queued changes are with the host now: what still exists counts as sent. */
function markBatchSent(review: Review): void {
  const { unsent, sent } = review.batch;
  for (const id of unsent) {
    if (review.notes.get(id)?._tag === "Saved") sent.add(id);
    else sent.delete(id);
  }
  unsent.clear();
}

/**
 * Paint the permanent status item. Multiplexer mode only: the row must never appear and vanish
 * mid-review, so it is set once at startup and updated from then on, never cleared.
 *
 * The context a watcher callback repaints from is the last one an event handed us. A registration
 * Hunk has replaced can no longer paint, and not every context carries a status line, so a
 * context that cannot paint here is skipped: the next event repaints from its own.
 */
function paintLiveStatus(review: Review, live: LiveStatus, context?: StatusLineHost): void {
  const host = context ?? live.host;
  if (host === undefined) return;
  live.host = host;
  const controls = host.statusLine;
  if (controls === undefined) return;
  const { config } = review.launch;
  const spans: ExtensionStatusSpan[] = [];
  if (config.comments === "batch") {
    const queued = review.batch.unsent.size;
    spans.push({
      text: `pi-hunk batch · ${queued} queued · ${batchSentCount(review)} sent`,
      tone: "muted",
    });
    if (queued > 0)
      spans.push({ text: ` · ${config.prefix} ${config.send} to send`, tone: "accent" });
  } else {
    spans.push({ text: `pi-hunk live · ${sentCount(review)} sent`, tone: "muted" });
  }
  if (live.tree._tag !== "Off" && live.tree.filesChanged)
    spans.push({ text: " · files changed, r to refresh", tone: "accent" });
  try {
    controls.set({ id: LIVE_STATUS_ID, spans });
  } catch {
    // A context from a replaced registration cannot paint; the next event repaints its own.
  }
}

/**
 * Follow the working tree so the status item can report that the files moved. Hunk shows nothing
 * until the user presses `r`, so this only reports: no reload, no notice, no navigation. A
 * platform that cannot watch recursively, or a failing watch, leaves the rest of the review as
 * it is.
 */
function watchWorkingTree(review: Review, live: LiveStatus): void {
  try {
    const watcher = watch(review.launch.cwd, { recursive: true }, (_event, filename) => {
      // Hunk keeps its own git state in `.git`; the reviewed files are everything else.
      const name = filename?.replace(/\\/g, "/");
      if (name === ".git" || name?.startsWith(".git/")) return;
      restartBurst(review, live);
    });
    // An unwatchable tree is not a review failure: stop following it and keep the review.
    watcher.on("error", () => loseWatcher(review, live));
    live.tree = { _tag: "Watching", watcher, filesChanged: false };
  } catch {
    live.tree = { _tag: "Unwatchable", filesChanged: false };
  }
}

/** One write restarts the burst: it is reported once the tree stays quiet for the debounce. */
function restartBurst(review: Review, live: LiveStatus): void {
  const tree = live.tree;
  if (tree._tag !== "Watching") return;
  clearTimeout(tree.burst);
  const burst = setTimeout(() => settleBurst(review, live), WORKING_TREE_DEBOUNCE_MS);
  // The indicator must not keep Hunk's process alive once the review is over.
  burst.unref();
  live.tree = { ...tree, burst };
}

function settleBurst(review: Review, live: LiveStatus): void {
  const tree = live.tree;
  if (tree._tag !== "Watching") return;
  live.tree = { _tag: "Watching", watcher: tree.watcher, filesChanged: true };
  paintLiveStatus(review, live);
}

/**
 * A failed watcher reports nothing more. A write its burst already saw still happened, so that is
 * reported now; a closed tree just paints no further changes.
 */
function loseWatcher(review: Review, live: LiveStatus): void {
  const tree = live.tree;
  if (tree._tag !== "Watching") return;
  clearTimeout(tree.burst);
  const pending = tree.burst !== undefined;
  live.tree = { _tag: "Unwatchable", filesChanged: tree.filesChanged || pending };
  closeWatcher(tree.watcher);
  if (pending) paintLiveStatus(review, live);
}

/** Hunk mounted the files on disk, so nothing is behind anymore; a pending burst still reports. */
function treeLoaded(live: LiveStatus): void {
  if (live.tree._tag !== "Off") live.tree = { ...live.tree, filesChanged: false };
}

/**
 * The watcher belongs to its registration: a replacement starts its own, and a closed tree must
 * not leave a burst painting into a review this registration no longer owns.
 */
function stopWatching(live: LiveStatus): void {
  const tree = live.tree;
  if (tree._tag === "Watching") {
    clearTimeout(tree.burst);
    closeWatcher(tree.watcher);
  }
  live.tree = { _tag: "Off" };
}

function closeWatcher(watcher: FSWatcher): void {
  try {
    watcher.close();
  } catch {
    // Already closed.
  }
}

/**
 * True when the revision's new side is the working tree, so the file on disk can have moved since
 * Hunk read it. `diff`, `branch`, and `codebase` all show the working tree as their new side.
 */
function newSideIsWorkingTree(revision: Revision): boolean {
  return (
    revision.kind === "working-tree" || revision.kind === "branch" || revision.kind === "codebase"
  );
}

/**
 * True when the working-tree file no longer carries the reviewed NEW-side lines of `range`.
 *
 * Multiplexer mode only, where the agent keeps writing while the reviewer reads: the patch Hunk
 * mounted is what the comment's line numbers name, so it is what the file is compared against.
 * One file read is cheap enough for the save path; an unreadable or missing file is exactly the
 * case this flag exists for.
 */
function workingTreeMoved(
  cwd: string,
  path: string,
  file: ReviewedFile,
  range: readonly [number, number],
): boolean {
  const reviewed = newSideLines(file.patch, range);
  if (reviewed === undefined) return false;
  let current: readonly string[];
  try {
    current = readFileSync(join(cwd, path), "utf8").split("\n");
  } catch {
    return true;
  }
  for (const [line, text] of reviewed) if (current[line - 1] !== text) return true;
  return false;
}

/** Compile physical Alt spellings emitted by Hunk's public Kitty and legacy events. */
function compileHunkKey(chord: string) {
  const parsed = parseKeyChord(chord);
  if ("error" in parsed) throw new Error(parsed.error);
  // Hunk calls the legacy Alt flag `meta`; Kitty Alt sets both flags.
  // Super/Cmd carries neither flag, and must not gain an Alt interpretation.
  const kittyAlt = parsed.option ? { ...parsed, meta: true } : undefined;
  const legacyAlt = parsed.option ? { ...parsed, meta: true, option: false } : undefined;
  return {
    bindings: parsed.option ? [chord, `meta+${chord}`, chord.replace("alt+", "meta+")] : chord,
    matches(key: ExtensionKeyEvent): boolean {
      return (
        matchesKeyChord(parsed, key) ||
        (kittyAlt !== undefined && matchesKeyChord(kittyAlt, key)) ||
        (legacyAlt !== undefined && matchesKeyChord(legacyAlt, key))
      );
    },
  };
}

function append(review: Review, event: ReviewEvent): void {
  appendFileSync(review.launch.journal, `${JSON.stringify(event)}\n`, { encoding: "utf8" });
}

/** Full object ids: 40 hex for SHA-1 repositories, 64 for SHA-256 ones. */
const GIT_OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * Run one git query in the reviewed repository; null when git cannot answer it.
 *
 * Asynchronous on purpose: `changeset_loaded` is emitted while Hunk is mounting the review, so a
 * synchronous query would freeze the render for every spawn. Nothing here rejects; a revision
 * that git cannot answer is recorded as `unresolved` instead.
 */
function gitQuery(cwd: string, args: readonly string[]): Promise<string | null> {
  const { promise, resolve } = Promise.withResolvers<string | null>();
  execFile(
    "git",
    args,
    { cwd, encoding: "utf8", timeout: 2_000, maxBuffer: 1024 * 1024 },
    (error, stdout) => {
      if (error) return resolve(null);
      const output = stdout.trim();
      resolve(output.length > 0 ? output : null);
    },
  );
  return promise;
}

/** Resolve one revision to a full commit SHA, or null when git cannot name a commit. */
async function resolveCommit(cwd: string, revision: string): Promise<string | null> {
  const commit = await gitQuery(cwd, ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]);
  return commit !== null && GIT_OBJECT_ID.test(commit) ? commit : null;
}

/**
 * The shortest length git itself uses to name every one of `ids` unambiguously, as
 * `git log --oneline` would. A full SHA stays the identity; this only shortens what the agent
 * reads. When git cannot answer, the full length keeps the id usable.
 */
async function abbreviation(cwd: string, ids: readonly string[]): Promise<number> {
  const lengths = await Promise.all(
    ids.map(async (id) => {
      const short = await gitQuery(cwd, ["rev-parse", "--short", id]);
      return short !== null && id.startsWith(short) ? short.length : id.length;
    }),
  );
  return Math.max(...lengths);
}

/**
 * The empty tree id of each reviewed repository. It is a constant of the object format, so one
 * query per repository answers every root-commit range; Hunk's abbreviated ids are matched
 * against it by prefix instead of asking git to expand an object it does not have.
 */
const emptyTreeIds = new Map<string, Promise<string | null>>();

function emptyTreeId(cwd: string): Promise<string | null> {
  const cached = emptyTreeIds.get(cwd);
  if (cached !== undefined) return cached;
  const query = gitQuery(cwd, ["hash-object", "-t", "tree", "/dev/null"]);
  emptyTreeIds.set(cwd, query);
  return query;
}

/** True when `revision` names the empty tree, the base Hunk reports for a root commit. */
async function resolvesToEmptyTree(cwd: string, revision: string): Promise<boolean> {
  const empty = await emptyTreeId(cwd);
  if (empty === null) return false;
  const lower = revision.toLowerCase();
  if (lower === empty) return true;
  // Hunk abbreviates history ids, and the empty tree is usually absent from the object
  // database, so git cannot expand that abbreviation; match it by prefix instead.
  if (lower.length >= 4 && /^[0-9a-f]+$/.test(lower) && empty.startsWith(lower)) return true;
  return (
    (await gitQuery(cwd, ["rev-parse", "--verify", "--quiet", `${revision}^{tree}`])) === empty
  );
}

/**
 * Recover the reviewed revision from the display title Hunk reports with a changeset.
 *
 * The extension API exposes no structured revision on `changeset_loaded`, so the title
 * is parsed and every id it names is verified with git in the reviewed repository.
 * Hunk 0.24.1 emits `"<repo> show <ref>"` (the show view's `HEAD`, or a history
 * selection of a single root commit) and `"<repo> <from>..<to>"` (a history range,
 * where `from` is the empty tree when the selection reaches the root commit). Anything
 * that does not resolve is recorded verbatim as `unresolved`; a SHA is never guessed.
 *
 * The views that compare the working tree to one known commit name their revision by
 * themselves: their title is `<repo> <sha>`, which says nothing the view has not already decided,
 * so they are answered before the title is read.
 */
async function resolveRevision(launch: ReviewLaunch, view: View, title: string): Promise<Revision> {
  const { cwd } = launch;
  if (view === "diff") return { kind: "working-tree" };
  if (view === "codebase") return { kind: "codebase" };
  if (view === "branch") {
    const base = launch.base;
    if (base === undefined) return { kind: "unresolved", description: title };
    return { kind: "branch", base, abbrev: await abbreviation(cwd, [base]) };
  }
  const unresolved: Revision = { kind: "unresolved", description: title };
  const tokens = title.trim().split(/\s+/);
  const target = tokens[tokens.length - 1];
  if (!target) return unresolved;
  const separator = target.indexOf("..");
  if (separator >= 0) {
    const to = await resolveCommit(cwd, target.slice(separator + 2));
    if (to === null) return unresolved;
    const fromToken = target.slice(0, separator);
    if (fromToken.length === 0) return { kind: "range", to, abbrev: await abbreviation(cwd, [to]) };
    const from = await resolveCommit(cwd, fromToken);
    if (from !== null)
      return { kind: "range", from, to, abbrev: await abbreviation(cwd, [from, to]) };
    return (await resolvesToEmptyTree(cwd, fromToken))
      ? { kind: "range", to, abbrev: await abbreviation(cwd, [to]) }
      : unresolved;
  }
  if (tokens[tokens.length - 2] !== "show") return unresolved;
  const commit = await resolveCommit(cwd, target);
  if (commit === null) return unresolved;
  const parent = await resolveCommit(cwd, `${commit}^1`);
  const abbrev = await abbreviation(cwd, parent === null ? [commit] : [commit, parent]);
  return { kind: "commit", commit, ...(parent === null ? {} : { parent }), abbrev };
}

/**
 * True when every id the title names is a commit id, so the same title provably names the same
 * revision. A symbolic target (`HEAD`, a branch) does not: the commit it points at can move
 * between two mounts of the same title, so such a changeset is always re-resolved.
 */
function titleNamesCommits(title: string): boolean {
  const target = title.trim().split(/\s+/).pop();
  if (!target) return false;
  return target.split("..").every((token) => token === "" || /^[0-9a-f]{4,64}$/i.test(token));
}

// View lifecycle: every transition of `ReviewState` lives here, and no handler mutates it
// field by field. The view Hunk shows is read from the changeset, never from this state.

/** The view Hunk shows: the launch view until Hunk mounts its first changeset. */
function mountedAs(launch: ReviewLaunch, changeset: ChangesetState): Mount {
  return changeset._tag === "Absent" ? { _tag: "Known", view: launch.view } : changeset.mount;
}

/**
 * The view the next mount was asked for. Hunk reports no view with `changeset_loaded`, so the
 * reload this registration gave Hunk is the only evidence: while one runs, the mount it answers
 * is that reload's view; once one is lost, the mount may be that view or the one Hunk still
 * shows, and nothing can tell them apart.
 */
function mountOf(reload: Reload, shown: Mount): Mount {
  if (reload._tag === "Running") return { _tag: "Known", view: reload.view };
  if (reload._tag === "Lost") return { _tag: "Unconfirmed", reload: reload.view };
  return shown;
}

/** Hunk mounted a changeset: the reload it answers, if any, is no longer waiting. */
function answerMount(state: ReviewState): ReviewState {
  if (state._tag !== "Switching") return state;
  const { reload } = state;
  return { ...state, reload: reload._tag === "Running" ? { _tag: "None" } : reload };
}

/**
 * Record one view request. A request while `Switching` only replaces the pending intent: the
 * running reconciler reads it after the reload it is waiting on, so the latest request wins.
 */
function requestSwitch(state: ReviewState, shown: Mount, target: View): SwitchRequest {
  if (state._tag === "Failed") return { _tag: "Ignored" };
  if (state._tag === "Switching") {
    return { _tag: "Queued", state: { ...state, requested: target } };
  }
  // Hunk is known to show the requested view, so there is nothing to reload. A mount a lost
  // reload left unconfirmed always switches, so the review lands on a view it can name again.
  if (state.reload._tag === "None" && shown._tag === "Known" && shown.view === target)
    return { _tag: "Ignored" };
  return {
    _tag: "Started",
    state: { _tag: "Switching", reload: state.reload, requested: target },
  };
}

/**
 * A switch ended before its reload could be confirmed: the review goes back to reviewing, and a
 * reload Hunk never answered is lost, so Hunk may still mount a view nobody recorded.
 */
function abandonSwitch(state: ReviewState): ReviewState {
  if (state._tag !== "Switching") return state;
  const { reload } = state;
  return {
    _tag: "Reviewing",
    reload: reload._tag === "Running" ? { _tag: "Lost", view: reload.view } : reload,
  };
}

// Capture state: session resolution, changeset mounting, and note records.

/** Parse `hunk session list --json` and return the one session this process owns. */
function parseOwnSession(output: string): string {
  const result: unknown = JSON.parse(output);
  if (
    !result ||
    typeof result !== "object" ||
    !("sessions" in result) ||
    !Array.isArray(result.sessions)
  ) {
    throw new Error("Hunk session list returned an invalid response");
  }
  const own = result.sessions.filter(
    (session: unknown): session is { pid: number; sessionId: string } =>
      !!session &&
      typeof session === "object" &&
      "pid" in session &&
      session.pid === process.pid &&
      "sessionId" in session &&
      typeof session.sessionId === "string" &&
      session.sessionId.length > 0,
  );
  if (own.length !== 1)
    throw new Error(
      `Expected one Hunk session for owned process ${process.pid}, found ${own.length}`,
    );
  return own[0]!.sessionId;
}

/** Run one `hunk` CLI control command in the reviewed repository. */
function control(review: Review, signal: AbortSignal, args: readonly string[]): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  execFile(
    "hunk",
    args,
    {
      cwd: review.launch.cwd,
      encoding: "utf8",
      signal,
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
    },
    (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || error.message));
      else resolve(stdout);
    },
  );
  return promise;
}

/**
 * Resolve the Hunk session this process owns. The session cannot change while the process
 * lives, so a failed lookup leaves it unknown and the next switch retries it.
 */
async function ownedSession(review: Review, signal: AbortSignal): Promise<string> {
  const state = review.session;
  if (state._tag === "Owned") return state.id;
  const id = parseOwnSession(await control(review, signal, ["session", "list", "--json"]));
  review.session = { _tag: "Owned", id };
  return id;
}

/** Record where Hunk says a note lives; a journaled note keeps its frozen evidence. */
function locateNote(review: Review, note: ExtensionReviewNote): void {
  const record = review.notes.get(note.id);
  review.notes.set(
    note.id,
    record?._tag === "Saved"
      ? { ...record, fileId: note.fileId, path: note.filePath }
      : { _tag: "Located", fileId: note.fileId, path: note.filePath },
  );
}

/**
 * Terminal transition of the capture lifecycle: the first failure becomes the journal's
 * `Failure` event and the one error notice the user sees. A later failure keeps the first
 * message, and every handler stops capturing once the review is `Failed`.
 *
 * Hunk stays open: the failure is already recorded, so the host refuses to submit the journal
 * when Hunk closes, and exiting here would drop the review (drafts included) mid-render and
 * leave the terminal in Hunk's alternate screen. Only a journal that cannot record the failure
 * itself leaves through exit code 74, because a partial journal would otherwise look
 * submittable.
 */
function failCapture(review: Review, context: ExtensionContext, error: unknown): void {
  if (review.state._tag === "Failed") return;
  const message = `pi-hunk cannot capture review feedback: ${error instanceof Error ? error.message : String(error)}`;
  review.state = { _tag: "Failed", message };
  let recorded = false;
  try {
    append(review, { _tag: "Failure", message });
    recorded = true;
  } catch {
    // The journal cannot name the cause, so the host could still read it as a complete review.
  }
  try {
    context.notify(message, "error");
  } catch {
    // A dying Hunk UI must not turn a reported capture failure into an exit of its own.
  }
  if (!recorded) process.exit(CAPTURE_FAILURE_EXIT_CODE);
}

async function saveMutation(
  review: Review,
  changeset: ChangesetState,
  note: ExtensionReviewSnapshotNote,
): Promise<void> {
  const record = review.notes.get(note.id);
  if (!record) throw new Error(`Hunk did not provide a public file path for saved note ${note.id}`);
  const file = changeset._tag === "Absent" ? undefined : changeset.files.get(record.fileId);
  const frozen = record._tag === "Saved" ? record.frozen : undefined;
  // A comment keeps the revision it was first saved against, even after the review reloads.
  // A changeset whose revision is still resolving is awaited: the note was saved while Hunk
  // showed that changeset, so it neither borrows the previous revision nor guesses one.
  let revision = frozen?.revision;
  if (revision === undefined && changeset._tag === "Present") revision = changeset.revision;
  if (revision === undefined && changeset._tag === "Reading") revision = await changeset.revision;
  if (revision === undefined)
    throw new Error(`Hunk loaded no reviewed revision before saved note ${note.id}`);
  const previousPath = frozen?.previousPath ?? file?.previousPath;
  // Like revisions, excerpts are fixed when a note is first saved: a later reload
  // must not rewrite the evidence for a comment that already exists.
  const excerpt =
    frozen?.excerpt ?? excerptFor(file?.patch ?? "", note.anchor.oldRange, note.anchor.newRange);
  const body =
    note.markup ?? (note.rationale ? `${note.summary}\n\n${note.rationale}` : note.summary);
  // A comment names the view its changeset was mounted as. A mount whose view a failed switch
  // left unconfirmed names the view that reload asked for: the revision recorded for it is
  // `unresolved`, so nothing claims Hunk showed that view when it mounted.
  const mount = mountedAs(review.launch, changeset);
  const view = frozen?.view ?? (mount._tag === "Known" ? mount.view : mount.reload);
  // Multiplexer mode only: the agent writes while the reviewer reads, so say whether the file
  // still carries the lines these line numbers name. A note pinned to the old side, or to a
  // revision that is not the working tree, has nothing on disk to compare.
  const stale =
    review.launch.config.mode === "multiplexer" &&
    newSideIsWorkingTree(revision) &&
    note.anchor.newRange !== undefined &&
    file !== undefined &&
    workingTreeMoved(review.launch.cwd, record.path, file, note.anchor.newRange);
  const saved: ReviewNote = {
    id: note.id,
    ...(note.parentId === undefined ? {} : { parentId: note.parentId }),
    view,
    revision,
    path: record.path,
    ...(previousPath === undefined ? {} : { previousPath }),
    ...(note.anchor.oldRange === undefined ? {} : { oldRange: note.anchor.oldRange }),
    ...(note.anchor.newRange === undefined ? {} : { newRange: note.anchor.newRange }),
    ...(excerpt === undefined ? {} : { excerpt }),
    ...(stale ? { stale: true as const } : {}),
    body,
  };
  append(review, { _tag: "Upsert", note: saved });
  review.notes.set(note.id, {
    _tag: "Saved",
    fileId: record.fileId,
    path: record.path,
    frozen: frozen ?? {
      view,
      revision,
      ...(previousPath === undefined ? {} : { previousPath }),
      ...(excerpt === undefined ? {} : { excerpt }),
    },
  });
}

/**
 * One reconciler per switch; the `Switching` state is its lock, so at most one reload is in
 * flight. Every iteration reads the freshest request, which is what lets a newer request
 * supersede the reload it arrived during instead of waiting behind it.
 *
 * The registration's signal is the other half of that lock: once it is aborted, this
 * registration is stopped, so the reconciler neither writes the review nor speaks for it. The
 * pending switch stays `Switching` for the registration that replaces this one.
 */
async function runSwitch(
  review: Review,
  context: ExtensionContext,
  signal: AbortSignal,
): Promise<void> {
  try {
    const session = await ownedSession(review, signal);
    while (!signal.aborted && review.state._tag === "Switching") {
      const state = review.state;
      const shown = mountedAs(review.launch, review.changeset);
      // Hunk answers a reload only after it mounted what the reload asked for, so with no reload
      // outstanding the recorded mount is what Hunk shows, and asking again changes nothing. A
      // reload this registration inherited was never answered, so it always reloads first.
      const shownView = shown._tag === "Known" ? shown.view : undefined;
      if (state.reload._tag === "None" && shownView === state.requested) {
        review.state = { _tag: "Reviewing", reload: { _tag: "None" } };
        return;
      }
      const target = state.requested;
      // `changeset_loaded` reads this while the reload runs, so it must name the reload that is
      // actually in flight, not an earlier one.
      review.state = { ...state, reload: { _tag: "Running", view: target } };
      await control(review, signal, [
        "session",
        "reload",
        session,
        "--",
        ...hunkArgs(target, review.launch.base),
      ]);
      if (signal.aborted) return;
      // The mount already answered this reload through `changeset_loaded`; this only matters if
      // Hunk's answer arrives without one.
      review.state = answerMount(review.state);
    }
  } catch (error) {
    // A stopped registration must not rewrite the review or report on it: the next
    // registration resumes the pending switch and confirms what actually mounted.
    if (signal.aborted) return;
    const state = review.state;
    if (state._tag !== "Switching") return;
    // A mount that did arrive was already recorded as this reload's answer. Otherwise Hunk may
    // still mount what it was last given, so that view is lost, never the previous one.
    review.state = abandonSwitch(state);
    const target = state.reload._tag === "None" ? state.requested : state.reload.view;
    try {
      context.notify(`pi-hunk could not switch to ${target}: ${String(error)}`, "error");
    } catch {
      // A dying Hunk UI must not turn a reported switch failure into an exit.
    }
  }
}

function switchView(
  review: Review,
  target: View,
  context: ExtensionContext,
  signal: AbortSignal,
): void {
  const request = requestSwitch(review.state, mountedAs(review.launch, review.changeset), target);
  if (request._tag === "Ignored") return;
  review.state = request.state;
  // The reconciler reports its own failure through the review's notice; this callback must
  // return to Hunk immediately.
  if (request._tag === "Started") {
    void runSwitch(review, context, signal);
  }
}

export default function hunkBridge(hunk: HunkExtensionAPI): void {
  if (hunk.apiVersion < 33) {
    throw new Error(
      `pi-hunk requires Hunk 0.25.0 (extension API 33) or newer; this Hunk reports API ${hunk.apiVersion}`,
    );
  }
  const raw = process.env[REVIEW_ENV];
  if (!raw) throw new Error("pi-hunk's review extension must be launched by its host integration");
  const parsed = JSON.parse(raw) as ReviewLaunch;
  const views: readonly View[] = ["diff", "show", "log", "branch", "codebase"];
  if (
    !parsed.journal ||
    !parsed.cwd ||
    !views.includes(parsed.view) ||
    (parsed.base !== undefined && (typeof parsed.base !== "string" || parsed.base.length === 0))
  ) {
    throw new Error("Invalid pi-hunk review launch");
  }
  const { config } = parseConfig(parsed.config);
  const launch: ReviewLaunch = {
    journal: parsed.journal,
    cwd: parsed.cwd,
    view: parsed.view,
    config,
    ...(parsed.base === undefined ? {} : { base: parsed.base }),
  };
  if (!ownedReview) {
    ownedReview = {
      launch,
      state: { _tag: "Reviewing", reload: { _tag: "None" } },
      session: { _tag: "Unknown" },
      changeset: { _tag: "Absent" },
      notes: new Map(),
      batch: { unsent: new Set(), sent: new Set() },
    };
  } else if (ownedReview.launch.journal !== launch.journal) {
    throw new Error("A Hunk process cannot own two pi-hunk review journals");
  }
  const review = ownedReview;
  const navigation: Navigation =
    launch.view === "log" ? { _tag: "History" } : { _tag: "SwitchableViews" };
  let bridge: BridgeState = { _tag: "Registered" };
  // Multiplexer mode's one status item and its working-tree watcher; unused in static mode.
  const live: LiveStatus = { tree: { _tag: "Off" } };
  // Journal writes run one at a time: a save waiting for its revision must not let a later note
  // event overtake it, and the journal keeps the order the user worked in.
  let capture: Promise<void> = Promise.resolve();
  // This registration's act gate: shutdown aborts it, and every awaited step that belongs to
  // the registration (session lookup, reload CLI, reconciler) observes it before acting.
  const cancel = new AbortController();
  const prefix = compileHunkKey(launch.config.prefix);
  const diff = compileHunkKey(launch.config.diff);
  const show = compileHunkKey(launch.config.show);
  const log = compileHunkKey(launch.config.log);
  const branch = compileHunkKey(launch.config.branch);
  const codebase = compileHunkKey(launch.config.codebase);
  const send = compileHunkKey(launch.config.send);
  const batching = launch.config.mode === "multiplexer" && launch.config.comments === "batch";

  /**
   * Hands the queued batch to the host. It runs on the capture chain, so a save still waiting
   * for its revision is journaled, and sent, before the `Send` that follows it.
   */
  function sendBatch(context: ExtensionContext): void {
    capture = capture.then(() => {
      if (bridge._tag !== "Running" || review.state._tag === "Failed") return;
      const queued = review.batch.unsent.size;
      if (queued > 0) {
        try {
          append(review, { _tag: "Send" });
        } catch (error) {
          failCapture(review, context, error);
          return;
        }
        markBatchSent(review);
        // A keyboard context carries no status line: repaint from the last one that did.
        paintLiveStatus(review, live);
      }
      try {
        context.notify(
          queued === 0
            ? "No queued comments to send."
            : `Sending ${queued} queued comment change${queued === 1 ? "" : "s"} to the agent.`,
          "info",
        );
      } catch {
        // A dying Hunk UI must not reject the capture chain every later save waits on.
      }
    });
  }

  hunk.on("startup", (_event, context) => {
    // Stopped is terminal: Hunk registers a replacement by importing the module again, so this
    // registration never revives and none of its handlers may act.
    if (bridge._tag === "Stopped") return;
    bridge = { _tag: "Running" };
    try {
      if (review.state._tag === "Failed") {
        context.notify(review.state.message, "error");
        return;
      }
      append(review, { _tag: "Ready" });
    } catch (error) {
      failCapture(review, context, error);
    }
    // Multiplexer mode owns one status item for the whole session: setting it here keeps the row
    // from appearing and disappearing later, and the watcher only ever changes its text.
    if (launch.config.mode === "multiplexer" && review.state._tag !== "Failed") {
      paintLiveStatus(review, live, context);
      if (live.tree._tag === "Off") watchWorkingTree(review, live);
    }
    // A switch left pending by the registration this one replaced gets its reconciler back. The
    // reload it left behind was never answered, so the reconciler reloads before it can finish.
    const state = review.state;
    if (state._tag === "Switching") {
      void runSwitch(review, context, cancel.signal);
    }
  });

  hunk.on("changeset_loaded", ({ changeset }, context) => {
    if (bridge._tag !== "Running") return;
    const state = review.state;
    if (state._tag === "Failed") return;
    // The view Hunk just mounted comes from the reload this registration gave it, never from a
    // view recorded before the switch: a reload whose CLI failed may still be mounted by Hunk,
    // and then nothing can tell which view it shows.
    const mount = mountOf(state.reload, mountedAs(review.launch, review.changeset));
    review.state = answerMount(state);
    // A changeset reached here because the user reloaded (`r`) or switched views, so the files
    // on disk are the ones this review now carries and nothing is behind anymore.
    if (launch.config.mode === "multiplexer") {
      treeLoaded(live);
      paintLiveStatus(review, live, context);
    }
    const files = new Map(
      changeset.files.map((file): [string, ReviewedFile] => [
        file.id,
        {
          patch: file.patch,
          ...(file.previousPath === undefined ? {} : { previousPath: file.previousPath }),
        },
      ]),
    );
    const title = changeset.title;
    const mounted = review.changeset;
    if (mount._tag === "Unconfirmed") {
      // The mount may be the view Hunk showed or the one a lost reload asked for, so no view can
      // name its revision: the title is recorded verbatim, like any revision git cannot answer.
      review.changeset = {
        _tag: "Present",
        mount,
        title,
        revision: { kind: "unresolved", description: title },
        files,
      };
      return;
    }
    // Remounting the changeset whose revision is already known only moves the files: the mount
    // and title are what the revision was derived from, so asking git again would repeat the
    // same question. `diff` is always the working tree, `branch` the base resolved at launch,
    // `codebase` the empty tree, and a title that names commit ids cannot go stale.
    const viewNamesRevision =
      mount.view === "diff" || mount.view === "branch" || mount.view === "codebase";
    const reusable = viewNamesRevision || titleNamesCommits(title);
    if (
      reusable &&
      mounted._tag !== "Absent" &&
      mounted.mount._tag === "Known" &&
      mounted.mount.view === mount.view &&
      mounted.title === title
    ) {
      review.changeset =
        mounted._tag === "Present"
          ? { _tag: "Present", mount, title, revision: mounted.revision, files }
          : { _tag: "Reading", mount, title, revision: mounted.revision, files };
      return;
    }
    // Resolution is asynchronous: Hunk mounts and paints this changeset now, and a note saved
    // before the revision lands waits for it instead of blocking the render here.
    const reading: ChangesetState = {
      _tag: "Reading",
      mount,
      title,
      revision: resolveRevision(review.launch, mount.view, title),
      files,
    };
    review.changeset = reading;
    void reading.revision.then((revision) => {
      // A newer mount owns the table by now, so this answer must not replace its entry.
      if (review.changeset !== reading) return;
      review.changeset = { _tag: "Present", mount, title, revision, files };
    });
  });

  hunk.on("note_created", ({ note }) => {
    if (bridge._tag === "Running" && !note.draft) locateNote(review, note);
  });
  hunk.on("note_edited", ({ note }) => {
    if (bridge._tag === "Running" && !note.draft) locateNote(review, note);
  });
  hunk.on("note_changed", ({ kind, note }, context) => {
    // The evidence is frozen at the event, like the save it belongs to: the changeset and view
    // Hunk showed when the note was committed, not whatever mounted while a save was queued.
    const state = review.state;
    const changeset = review.changeset;
    if (bridge._tag !== "Running" || state._tag === "Failed" || note.source !== "user") return;
    // A save can wait for a pending revision, so journal writes are serialized: an edit must
    // never overtake the save it edits, and the journal stays in the order the user worked.
    capture = capture.then(async () => {
      // A stopped registration or an earlier failure owns the review by the time this runs.
      if (bridge._tag !== "Running" || review.state._tag === "Failed") return;
      try {
        if (kind === "removed") {
          append(review, { _tag: "Remove", id: note.id });
          review.notes.delete(note.id);
        } else {
          await saveMutation(review, changeset, note);
        }
        if (batching) queueChange(review, note.id, kind === "removed");
        // The item counts what the journal holds, so it is repainted after the write, not before.
        if (launch.config.mode === "multiplexer") paintLiveStatus(review, live, context);
      } catch (error) {
        failCapture(review, context, error);
      }
    });
  });

  hunk.registerKeyboardMode({
    id: "prefix",
    title: "pi-hunk view",
    onKey(key, context) {
      // A stopped registration no longer owns this mode: Hunk has torn it down, so it neither
      // acts nor reports.
      if (bridge._tag === "Stopped") return "pass";
      // Exit before passing unknown input through to native Hunk commands.
      // Escape is owned and canceled by Hunk before this callback runs.
      context.keyboardModes.exitMode();
      // Sending works from every review, history included; outside batch comments the key is
      // Hunk's own.
      if (send.matches(key)) {
        if (!batching) return "pass";
        if (bridge._tag === "Running" && review.state._tag !== "Failed") sendBatch(context);
        return "handled";
      }
      if (navigation._tag === "History") {
        if (log.matches(key)) {
          if (bridge._tag === "Running" && review.state._tag !== "Failed") {
            context.commands.execute("hunk.app.quit");
          }
          return "handled";
        }
        if (
          diff.matches(key) ||
          show.matches(key) ||
          branch.matches(key) ||
          codebase.matches(key)
        ) {
          context.notify(
            "Switching views is unavailable in history-selected reviews. Use the log key to return to history.",
            "info",
          );
          return "handled";
        }
        return "pass";
      }
      const target = diff.matches(key)
        ? "diff"
        : show.matches(key)
          ? "show"
          : branch.matches(key)
            ? "branch"
            : codebase.matches(key)
              ? "codebase"
              : undefined;
      if (!target) return "pass";
      // The branch view compares a commit that only the host can find: without a base resolved at
      // launch there is no diff to load, so the review stays where it is.
      if (target === "branch" && launch.base === undefined) {
        context.notify(
          `pi-hunk could not find the branch's base commit at launch. Set "base" in the /hunk config file and reopen the review.`,
          "error",
        );
        return "handled";
      }
      if (bridge._tag === "Running") switchView(review, target, context, cancel.signal);
      return "handled";
    },
  });
  hunk.registerCommand(
    { id: "prefix", title: "Choose pi-hunk view", key: prefix.bindings },
    (context) => {
      if (bridge._tag !== "Running" || review.state._tag === "Failed") return;
      context.keyboardModes.enterMode("prefix");
    },
  );

  hunk.on("shutdown", () => {
    // Registry replacement is not review completion. No export, journal reset,
    // submission, or wait for the reload CLI under Hunk's 250ms deadline.
    if (bridge._tag === "Stopped") return;
    bridge = { _tag: "Stopped" };
    // Teardown is terminal for this registration: its handlers are no-ops from here on, and
    // aborting the signal stops the reconciler at its next step and kills its reload CLI. The
    // review is left exactly as it is — a pending `Switching` is neither flattened to the view
    // it came from nor reported as mounted, because only the replacing registration, reading
    // the changeset Hunk reloads for it, can tell what actually mounted.
    cancel.abort();
    // The watcher belongs to this registration: a replacement starts its own, and a closed tree
    // must not leave a burst painting into a review this registration no longer owns.
    stopWatching(live);
  });
}
