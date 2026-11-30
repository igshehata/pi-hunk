import { watch, type FSWatcher } from "node:fs";
import { open, mkdtemp, rm, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Config, ReviewEvent, ReviewLaunch, ReviewNote, View } from "./contract.js";
import { deliver, type DeliveryTarget, type SendUserMessage } from "./deliver.js";
import { formatLiveChange } from "./feedback.js";
import { sessionCwd, type HostContext } from "./host.js";
import {
  detectMultiplexer,
  resolveHunk,
  writeLauncher,
  type Multiplexer,
  type Pane,
} from "./multiplexer.js";
import { launchBase } from "./views.js";

/** What a live review needs from a session; `HostContext` satisfies it. */
type LiveContext = DeliveryTarget;

type LiveSession = { readonly ctx: HostContext; readonly config: Config };

export type LiveOpenResult = "opened" | "focused" | "unsupported" | "failed";

export interface LiveReview {
  /**
   * Opens the pane for `view`, or focuses the one already open. Resolves `unsupported` outside
   * Tern/Rex/Herdr, and `failed` once it has already reported why it could not open.
   */
  open(session: LiveSession, view: View): Promise<LiveOpenResult>;
  /** Closes the pane if one is open (session switch, reload, quit). Never throws. */
  close(): Promise<void>;
}

/**
 * The one review the host may currently have. `Opening` covers the launch; a torn-down review is
 * a `Closed` slot again, and the review itself records its own end in `reader`.
 */
type LiveState = { readonly _tag: "Closed" } | { readonly _tag: "Opening" } | LiveOpen;

/**
 * One journal read pass. `Reading` owns `offset`; `pending` is an append that landed during the
 * pass, so that same pass reads again instead of a second one racing it. `Stopped` is teardown:
 * the review reads nothing after it, including records already parsed from the last chunk.
 */
type JournalReader =
  | { readonly _tag: "Idle" }
  | { readonly _tag: "Reading"; pending: boolean }
  | { readonly _tag: "Stopped" };

/**
 * What a review ended up meaning for its journal. `Failed` is set when Hunk reports a failure and
 * read only at teardown, which then leaves the journal on disk: it holds the only copy of what
 * went wrong. Every other review is `Live`.
 */
type ReviewOutcome = { readonly _tag: "Live" } | { readonly _tag: "Failed" };

/**
 * One review living in a sibling pane. The journal is the only source of truth: Hunk appends a
 * record per saved change, and this state is what the agent has already been told about it.
 */
interface LiveOpen {
  readonly _tag: "Open";
  readonly pane: Pane;
  readonly multiplexer: Multiplexer;
  readonly cwd: string;
  readonly journal: string;
  readonly directory: string;
  readonly ctx: LiveContext;
  readonly config: Config;
  /** Note id to the `#n` the agent has seen; a number is never reused within one review. */
  readonly numbers: Map<string, number>;
  /** The newest note per id, so an edit or a delete can be described. */
  readonly notes: Map<string, ReviewNote>;
  /**
   * Batch comments: the newest state of every note changed since the last batch, in the order
   * each was first touched; `undefined` is a deletion. A rewrite of a queued note replaces its
   * entry, so a batch says what the note ended up as, not every save on the way.
   */
  readonly queued: Map<string, ReviewNote | undefined>;
  next: number;
  watcher: FSWatcher | undefined;
  /** Bytes of the journal already parsed. */
  offset: number;
  /** Bytes after the last newline: a torn append is not a record until its newline lands. */
  partial: Buffer;
  /** Aborts the deliveries still queued for a review that is going away. */
  readonly cancel: AbortController;
  /** Deliveries run on one chain, so the agent reads comments in the order they were saved. */
  sending: Promise<void>;
  /** The journal reader; teardown parks it in `Stopped`, which is also the first-teardown latch. */
  reader: JournalReader;
  /** The review's own outcome: whether teardown must keep this journal on disk. */
  outcome: ReviewOutcome;
  /** A malformed record is reported once per review, not once per read. */
  warned: boolean;
  /** An unreadable journal is reported once per review, not once per append. */
  warnRead: boolean;
}

const asError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

/** Everything a live message shows; a rewrite that changes none of it is not worth a turn. */
function sameNote(a: ReviewNote, b: ReviewNote): boolean {
  return (
    a.path === b.path &&
    a.previousPath === b.previousPath &&
    a.excerpt === b.excerpt &&
    a.body === b.body &&
    (a.stale === true) === (b.stale === true) &&
    sameRange(a.oldRange, b.oldRange) &&
    sameRange(a.newRange, b.newRange)
  );
}

function sameRange(
  a: readonly [number, number] | undefined,
  b: readonly [number, number] | undefined,
): boolean {
  return a === undefined || b === undefined ? a === b : a[0] === b[0] && a[1] === b[1];
}

export function createLiveReview(bindings: {
  readonly bridge: string;
  readonly sendUserMessage: SendUserMessage;
  /** Names a kept journal on stderr once the terminal is restored; a quitting host shows no notice. */
  readonly announce: (journal: string) => void;
}): LiveReview {
  let state: LiveState = { _tag: "Closed" };
  /**
   * Open and close are serialized. A chord during a launch, or a quit during one, must not leave
   * a half-open review behind, and `queue` is what `close` waits on so a pane is never orphaned.
   */
  let queue: Promise<unknown> = Promise.resolve();

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = queue.then(work, work);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** The parent a reply points at, when the agent has already been told about it. */
  function parentOf(
    review: LiveOpen,
    id: string,
  ): { number: number; note: ReviewNote } | undefined {
    const number = review.numbers.get(id);
    const note = review.notes.get(id);
    return number === undefined || note === undefined ? undefined : { number, note };
  }

  /**
   * Sends one live message. Deliveries are chained: `interrupt` delivery can wait a long time for
   * the turn to stop, and a comment saved meanwhile must still arrive after the one before it.
   */
  function send(review: LiveOpen, message: string): Promise<void> {
    review.sending = review.sending
      .then(() =>
        deliver(
          review.ctx,
          bindings.sendUserMessage,
          review.config.delivery,
          message,
          review.cancel.signal,
          review.journal,
        ),
      )
      .catch((error: unknown) => {
        // A host that throws while accepting the message still leaves the journal on disk.
        if (review.reader._tag !== "Stopped")
          review.ctx.ui.notify(`Hunk review failed: ${asError(error).message}`, "error");
      });
    return review.sending;
  }

  /** The message for one saved note, or nothing when the agent already read exactly this. */
  function upsert(review: LiveOpen, note: ReviewNote): string | undefined {
    const number = review.numbers.get(note.id);
    if (number === undefined) {
      const assigned = review.next++;
      review.numbers.set(note.id, assigned);
      const parent = note.parentId === undefined ? undefined : parentOf(review, note.parentId);
      review.notes.set(note.id, note);
      return formatLiveChange(
        parent === undefined
          ? { kind: "added", number: assigned, note }
          : { kind: "added", number: assigned, note, parent },
      );
    }
    const previous = review.notes.get(note.id);
    review.notes.set(note.id, note);
    if (previous !== undefined && sameNote(previous, note)) return undefined;
    return formatLiveChange({ kind: "edited", number, note });
  }

  /** The retraction for one deleted note, or nothing when the agent never saw it. */
  function remove(review: LiveOpen, id: string): string | undefined {
    const number = review.numbers.get(id);
    if (number === undefined) return undefined;
    review.numbers.delete(id);
    review.notes.delete(id);
    return formatLiveChange({ kind: "deleted", number });
  }

  /** Live comments go out now; batch comments wait for the reviewer's send. */
  function change(review: LiveOpen, id: string, note: ReviewNote | undefined): void {
    if (review.config.comments === "batch") {
      // A note the agent never saw, deleted before its batch went out, owes the agent nothing.
      if (note === undefined && !review.numbers.has(id)) review.queued.delete(id);
      else review.queued.set(id, note);
      return;
    }
    const message = note === undefined ? remove(review, id) : upsert(review, note);
    if (message !== undefined) void send(review, message);
  }

  /**
   * Sends every queued change as one message, numbered in the order the changes were first made,
   * so a reply queued with its parent still names the parent's number.
   */
  function sendBatch(review: LiveOpen): void {
    const messages: string[] = [];
    for (const [id, note] of review.queued) {
      const message = note === undefined ? remove(review, id) : upsert(review, note);
      if (message !== undefined) messages.push(message);
    }
    review.queued.clear();
    if (messages.length > 0) void send(review, messages.join("\n\n---\n\n"));
  }

  async function exited(review: LiveOpen, status: number): Promise<void> {
    // Quitting Hunk sends what is still queued, like closing a full-screen review does.
    sendBatch(review);
    if (status !== 0) {
      review.ctx.ui.notify(
        `Hunk exited with code ${status}. Your comments were sent. Journal: ${review.journal}`,
        "warning",
      );
      // Whatever is already chained was read from the journal before this record: deliver it,
      // then let the teardown abort the chain's signal for anything still to come. The pane is
      // left alone: Tern keeps a failed program's pane open so its error output stays readable.
      await review.sending;
      await tearDown(review, true, false);
      return;
    }
    // Every comment has now been handed over, live or in the last batch; only the chained
    // deliveries still need to land before the review goes away.
    await review.sending;
    await tearDown(review, review.outcome._tag === "Failed");
  }

  function apply(review: LiveOpen, line: string): void {
    let event: ReviewEvent;
    try {
      event = JSON.parse(line) as ReviewEvent;
    } catch {
      // A torn append costs that record only; the rest of the journal still reaches the agent.
      if (!review.warned) {
        review.warned = true;
        review.ctx.ui.notify(
          `Hunk journal ${review.journal} contains a record that could not be read; it was skipped.`,
          "warning",
        );
      }
      return;
    }
    switch (event._tag) {
      case "Ready":
        // The bridge announcing itself; no comment changed.
        return;
      case "Upsert":
        change(review, event.note.id, event.note);
        return;
      case "Remove":
        change(review, event.id, undefined);
        return;
      case "Send":
        sendBatch(review);
        return;
      case "Failure":
        review.outcome = { _tag: "Failed" };
        review.ctx.ui.notify(
          `Hunk reported a failure: ${event.message}\nJournal: ${review.journal}`,
          "error",
        );
        return;
      case "Exited":
        void exited(review, event.status);
        return;
    }
  }

  /** Reads everything appended since `offset`, parsing only records whose newline is written. */
  async function readOnce(review: LiveOpen): Promise<void> {
    let handle: FileHandle;
    try {
      handle = await open(review.journal, "r");
    } catch (error) {
      if (!review.warnRead) {
        review.warnRead = true;
        review.ctx.ui.notify(
          `Hunk journal ${review.journal} could not be read: ${asError(error).message}`,
          "warning",
        );
      }
      return;
    }
    try {
      const { size } = await handle.stat();
      if (size <= review.offset) return;
      const chunk = Buffer.alloc(size - review.offset);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, review.offset);
      review.offset += bytesRead;
      // Bytes, not text: a multi-byte character split across two appends must survive the join.
      const text = Buffer.concat([review.partial, chunk.subarray(0, bytesRead)]);
      const end = text.lastIndexOf(0x0a);
      if (end === -1) {
        review.partial = text;
        return;
      }
      review.partial = Buffer.from(text.subarray(end + 1));
      for (const line of text.subarray(0, end).toString("utf8").split("\n")) {
        // An `Exited` record tears the review down; the records after it are not comments.
        if (review.reader._tag === "Stopped") return;
        if (line.length === 0) continue;
        apply(review, line);
      }
    } catch (error) {
      if (!review.warnRead) {
        review.warnRead = true;
        review.ctx.ui.notify(
          `Hunk journal ${review.journal} could not be read: ${asError(error).message}`,
          "warning",
        );
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  /**
   * Reads the journal. One pass at a time, and the pass re-checks `pending`: an append that lands
   * while the reader is busy would otherwise be lost with the event that saw it.
   */
  function schedule(review: LiveOpen): void {
    const reader = review.reader;
    if (reader._tag === "Stopped") return;
    if (reader._tag === "Reading") {
      // A pass is running; it picks this append up on its next round.
      reader.pending = true;
      return;
    }
    review.reader = { _tag: "Reading", pending: true };
    void (async () => {
      try {
        for (;;) {
          const current = review.reader;
          if (current._tag !== "Reading" || !current.pending) return;
          current.pending = false;
          await readOnce(review);
        }
      } finally {
        const current = review.reader;
        // A teardown mid-pass stopped the reader for good; otherwise the pass parks it idle.
        if (current._tag === "Reading") review.reader = { _tag: "Idle" };
      }
    })();
  }

  /**
   * Releases one review. `keepDirectory` keeps the journal a notice named as the only copy of what
   * went wrong; otherwise nothing in it is worth keeping. `closePane` is false only after Hunk
   * failed, when its pane still shows why.
   */
  async function tearDown(
    review: LiveOpen,
    keepDirectory: boolean,
    closePane = true,
  ): Promise<void> {
    if (review.reader._tag === "Stopped") return;
    review.reader = { _tag: "Stopped" };
    // The slot holds the newest review; an older one tearing down late must not clear it.
    if (state === review) state = { _tag: "Closed" };
    review.watcher?.close();
    if (closePane) await review.multiplexer.close(review.pane).catch(() => undefined);
    review.cancel.abort();
    if (!keepDirectory)
      await rm(review.directory, { recursive: true, force: true }).catch(() => undefined);
  }

  async function openNow(session: LiveSession, view: View): Promise<LiveOpenResult> {
    const cwd = sessionCwd(session.ctx);
    const current = state;
    if (current._tag === "Open") {
      const alive = await current.multiplexer.alive(current.pane).catch(() => false);
      if (alive && resolve(current.cwd) === resolve(cwd)) {
        try {
          await current.multiplexer.focus(current.pane);
        } catch (error) {
          // The review is open; the host must not open a second one over a focus failure.
          current.ctx.ui.notify(
            `Hunk could not focus the pane: ${asError(error).message}`,
            "error",
          );
        }
        return "focused";
      }
      // The pane went away without its `Exited` record (killed, or crashed before the trap ran), or
      // the session moved to another directory (OMP's `/move` or `/wt`) and the pane reviews the
      // old one. Either way the same agent still owns the saved comments: the queued ones go to it
      // before the pane closes and a review opens where the session is now.
      sendBatch(current);
      await current.sending;
      await tearDown(current, current.outcome._tag === "Failed");
    }
    const multiplexer = detectMultiplexer(process.env);
    if (multiplexer === undefined) return "unsupported";
    state = { _tag: "Opening" };
    let directory: string | undefined;
    let pane: Pane | undefined;
    try {
      const hunk = await resolveHunk(process.env);
      // Every launch carries the base when one exists: the bridge needs it to switch to the
      // branch view inside Hunk. Only that view refuses to open without one.
      const resolvedBase = await launchBase(cwd, session.config, view);
      if (resolvedBase._tag === "Refused") throw new Error(resolvedBase.message);
      directory = await mkdtemp(join(tmpdir(), "pi-hunk-"));
      const journal = join(directory, "notes.jsonl");
      // Created here, empty: the launcher only ever appends, and the reader starts at byte 0.
      await writeFile(journal, "", { mode: 0o600, flag: "wx" });
      const launcher = join(directory, "launch.sh");
      const launch: ReviewLaunch = {
        cwd,
        view,
        config: session.config,
        journal,
        ...(resolvedBase.base === undefined ? {} : { base: resolvedBase.base }),
      };
      await writeLauncher(launcher, {
        hunk,
        bridge: bindings.bridge,
        launch,
        env: process.env,
      });
      pane = await multiplexer.open(cwd, launcher);
      const review: LiveOpen = {
        _tag: "Open",
        pane,
        multiplexer,
        cwd,
        journal,
        directory,
        ctx: session.ctx,
        config: session.config,
        numbers: new Map(),
        notes: new Map(),
        queued: new Map(),
        next: 1,
        watcher: undefined,
        offset: 0,
        partial: Buffer.alloc(0),
        cancel: new AbortController(),
        sending: Promise.resolve(),
        reader: { _tag: "Idle" },
        outcome: { _tag: "Live" },
        warned: false,
        warnRead: false,
      };
      review.watcher = watch(journal, () => schedule(review));
      state = review;
      // The bridge may have written its handshake before the watcher existed: read from byte 0.
      schedule(review);
      return "opened";
    } catch (error) {
      // A pane without a journal to read is useless: close it before saying what failed.
      if (pane !== undefined) await multiplexer.close(pane).catch(() => undefined);
      if (directory !== undefined)
        await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      state = { _tag: "Closed" };
      session.ctx.ui.notify(
        `Hunk could not open in ${multiplexer.name}: ${asError(error).message}`,
        "error",
      );
      return "failed";
    }
  }

  function closeNow(): Promise<void> {
    const current = state;
    // `Opening` cannot be observed here: the queue means a launch has finished before a close runs.
    if (current._tag !== "Open") return Promise.resolve();
    // The session is going away, so an unsent batch has no agent to go to: its journal is kept
    // and named, never sent into whichever session comes next.
    const unsent = current.queued.size;
    if (unsent > 0) {
      current.ctx.ui.notify(
        `Hunk review closed with ${unsent} unsent comment change${unsent === 1 ? "" : "s"}. Journal: ${current.journal}`,
        "warning",
      );
      bindings.announce(current.journal);
    }
    return tearDown(current, current.outcome._tag === "Failed" || unsent > 0);
  }

  return {
    open: (session, view) => enqueue(() => openNow(session, view)),
    close: () => enqueue(closeNow),
  };
}
