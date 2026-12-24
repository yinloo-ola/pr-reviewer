import type * as vscode from 'vscode';
import {
  applyLineChangesToMap,
  buildLineMap,
  docLineOf,
  type LineContentChange,
  type LineMap,
  type MappedLineRange,
  mapRangesForDisplay,
  mapRangesToDoc,
  mapRangeToPr,
  nearestDocLine,
  splitLines,
} from '../core/lineMap';
import type { LineRange, PrContext } from '../core/types';

const TYPING_PAUSE_MS = 200;
// Retried after this delay, not on every typing pause.
const FAILED_PR_TEXT_RETRY_MS = 30_000;

interface MappedDocument {
  headSha: string;
  text: string | undefined;
  docVersion?: number;
  map: LineMap | undefined;
}

interface QueuedEditEvent {
  changes: readonly LineContentChange[];
  version: number;
  lineCount: number;
}

type PrTextReads = Map<string, Promise<string | undefined>>;

// Best effort: the previous map stays until the next edit.
const keepPreviousMapOnFailure = () => undefined;

function isMappableInPr(pr: PrContext, filePath: string): boolean {
  const file = pr.files.get(filePath);
  return file !== undefined && file.classification !== 'removed';
}

export class LocalDrift implements vscode.Disposable {
  private readonly mappedDocuments = new Map<string, MappedDocument>();
  private readonly typingPauseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingEdits = new Map<string, QueuedEditEvent[] | 'fallback'>();
  private readonly inFlightSyncs = new Map<string, Promise<void>>();
  private readonly retryTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly failedReads = new Set<string>();
  private prTextReads: PrTextReads = new Map();
  private prLinesCache = new Map<string, readonly string[]>();
  private prTextReadsHeadSha: string | undefined;
  private generation = 0;

  constructor(
    private readonly deps: {
      getPr: () => PrContext | undefined;
      fileKeyOf: (doc: vscode.TextDocument) => string | undefined;
      readPrText: (pr: PrContext, filePath: string) => Promise<string | undefined>;
      onChanged: (filePath: string) => void;
      retryReadAfterMs?: number;
    }
  ) {}

  track(
    doc: vscode.TextDocument,
    delayMs = TYPING_PAUSE_MS,
    contentChanges?: readonly LineContentChange[]
  ): void {
    const pr = this.deps.getPr();
    if (!pr) return;
    if (doc.uri?.scheme && doc.uri.scheme !== 'file') return;
    const filePath = this.deps.fileKeyOf(doc);
    if (!filePath) return;
    const previous = this.mappedDocuments.get(filePath);
    if (this.matchesDocumentVersion(previous, pr.headSha, doc)) return;
    if (typeof doc.version === 'number' && this.inFlightSyncs.has(this.inFlightSyncKey(filePath, pr.headSha, doc.version))) {
      return;
    }
    this.queueEditEvent(filePath, pr.headSha, previous, doc, contentChanges);
    clearTimeout(this.typingPauseTimers.get(filePath));
    const timer = setTimeout(() => this.syncAfterTypingPause(filePath, doc), delayMs);
    this.typingPauseTimers.set(filePath, timer);
  }

  private queueEditEvent(
    filePath: string,
    headSha: string,
    previous: MappedDocument | undefined,
    doc: vscode.TextDocument,
    contentChanges: readonly LineContentChange[] | undefined
  ): void {
    if (
      !contentChanges ||
      contentChanges.length === 0 ||
      !previous?.map ||
      previous.headSha !== headSha ||
      previous.docVersion === undefined ||
      typeof doc.version !== 'number' ||
      typeof doc.lineCount !== 'number'
    ) {
      this.pendingEdits.set(filePath, 'fallback');
      return;
    }
    const existing = this.pendingEdits.get(filePath);
    if (existing === 'fallback') return;
    const event: QueuedEditEvent = {
      changes: [...contentChanges],
      version: doc.version,
      lineCount: doc.lineCount,
    };
    if (existing) existing.push(event);
    else this.pendingEdits.set(filePath, [event]);
  }

  async sync(doc: vscode.TextDocument): Promise<void> {
    if (doc.uri?.scheme && doc.uri.scheme !== 'file') return;
    const filePath = this.deps.fileKeyOf(doc);
    if (!filePath || typeof doc.getText !== 'function') return;
    const docVersion = typeof doc.version === 'number' ? doc.version : undefined;
    await this.syncWith(filePath, () => doc.getText(), docVersion);
  }

  async syncText(filePath: string, text: string): Promise<void> {
    await this.syncWith(filePath, () => text, undefined);
  }

  private matchesDocumentVersion(
    previous: MappedDocument | undefined,
    headSha: string,
    doc: vscode.TextDocument
  ): boolean {
    return Boolean(
      previous && previous.headSha === headSha && typeof doc.version === 'number' && previous.docVersion === doc.version
    );
  }

  private inFlightSyncKey(filePath: string, headSha: string, docVersion: number): string {
    return `${filePath}\0${headSha}\0${this.generation}\0${docVersion}`;
  }

  private async syncWith(
    filePath: string,
    readText: () => string,
    docVersion: number | undefined
  ): Promise<void> {
    clearTimeout(this.typingPauseTimers.get(filePath));
    this.typingPauseTimers.delete(filePath);
    this.pendingEdits.delete(filePath);
    const pr = this.deps.getPr();
    const previous = this.mappedDocuments.get(filePath);
    if (!pr || !isMappableInPr(pr, filePath)) {
      this.dropMap(filePath, previous);
      return;
    }
    if (previous && previous.headSha === pr.headSha && docVersion !== undefined && previous.docVersion === docVersion) {
      return;
    }
    const text = readText();
    if (previous && previous.headSha === pr.headSha && previous.text !== undefined && previous.text === text) {
      if (docVersion !== undefined) previous.docVersion = docVersion;
      return;
    }
    const key = docVersion !== undefined ? this.inFlightSyncKey(filePath, pr.headSha, docVersion) : undefined;
    const promise = this.remap(pr, filePath, text, docVersion).finally(() => {
      if (key && this.inFlightSyncs.get(key) === promise) this.inFlightSyncs.delete(key);
    });
    if (key) this.inFlightSyncs.set(key, promise);
    await promise;
  }

  retryFailedReads(): void {
    for (const filePath of this.failedReads) this.prTextReads.delete(filePath);
    this.failedReads.clear();
  }

  editorRangesOf(filePath: string, ranges: readonly LineRange[]): readonly LineRange[] {
    const map = this.currentMapFor(filePath);
    return map ? mapRangesToDoc(map, ranges) : ranges;
  }

  displayRangesOf(filePath: string, prRanges: readonly LineRange[]): MappedLineRange[] {
    const map = this.currentMapFor(filePath);
    return map ? mapRangesForDisplay(map, prRanges) : prRanges.map((range) => ({ displayRange: range, prRange: range }));
  }

  editorLineOf(filePath: string, prLine: number): number | undefined {
    const map = this.currentMapFor(filePath);
    return map ? docLineOf(map, prLine) : prLine;
  }

  nearestEditorLineIndex(filePath: string, prLine: number): number {
    const map = this.currentMapFor(filePath);
    const nearestEditorLine = map ? nearestDocLine(map, prLine) : prLine;
    return Math.max(0, nearestEditorLine - 1);
  }

  prRangeOf(filePath: string, range: LineRange): LineRange | undefined {
    const map = this.currentMapFor(filePath);
    return map ? mapRangeToPr(map, range) : range;
  }

  clear(): void {
    this.generation++;
    for (const timer of this.typingPauseTimers.values()) clearTimeout(timer);
    this.typingPauseTimers.clear();
    this.pendingEdits.clear();
    for (const timer of this.retryTimers) clearTimeout(timer);
    this.retryTimers.clear();
    this.mappedDocuments.clear();
    this.inFlightSyncs.clear();
    this.failedReads.clear();
    this.prTextReads = new Map();
    this.prLinesCache = new Map();
    this.prTextReadsHeadSha = undefined;
  }

  dispose(): void {
    this.clear();
  }

  private syncAfterTypingPause(filePath: string, doc: vscode.TextDocument): void {
    this.typingPauseTimers.delete(filePath);
    const pending = this.pendingEdits.get(filePath);
    this.pendingEdits.delete(filePath);
    if (pending && pending !== 'fallback' && this.applyQueuedEdits(filePath, pending)) {
      return;
    }
    this.sync(doc).catch(keepPreviousMapOnFailure);
  }

  private applyQueuedEdits(filePath: string, events: readonly QueuedEditEvent[]): boolean {
    const pr = this.deps.getPr();
    const previous = this.mappedDocuments.get(filePath);
    if (!pr || !previous?.map || previous.headSha !== pr.headSha || previous.docVersion === undefined) {
      return false;
    }
    let map: LineMap | undefined = previous.map;
    let expectedVersion = previous.docVersion;
    for (const event of events) {
      if (event.version !== expectedVersion + 1) return false;
      map = applyLineChangesToMap(map, event.changes, event.lineCount);
      if (!map) return false;
      expectedVersion = event.version;
    }
    // Clear text to undefined so later sync/syncText calls never falsely match a stale pre-edit snapshot.
    this.mappedDocuments.set(filePath, {
      headSha: pr.headSha,
      text: undefined,
      docVersion: expectedVersion,
      map,
    });
    this.deps.onChanged(filePath);
    return true;
  }

  private async remap(
    pr: PrContext,
    filePath: string,
    text: string,
    docVersion: number | undefined
  ) {
    const generation = this.generation;
    const prText = await this.prText(pr, filePath);
    // Cleared (suspended) or a newer head took over meanwhile.
    if (generation !== this.generation || this.isNoLongerHead(pr.headSha)) return;
    const latest = this.mappedDocuments.get(filePath);
    // Never let an older in-flight sync overwrite or drop a map already advanced to a newer doc.version.
    if (
      docVersion !== undefined &&
      latest?.headSha === pr.headSha &&
      latest.docVersion !== undefined &&
      docVersion < latest.docVersion
    ) {
      return;
    }
    if (prText === undefined) {
      // Unreadable for now: lines pass through until the retry delay lets the next sync read again.
      this.dropMap(filePath, latest);
      return;
    }
    if (latest && latest.headSha === pr.headSha && latest.text !== undefined && latest.text === text) {
      if (docVersion !== undefined && (latest.docVersion === undefined || docVersion > latest.docVersion)) {
        latest.docVersion = docVersion;
      }
      return;
    }
    const prLines = prText === text ? undefined : this.cachedPrLines(pr.headSha, filePath, prText);
    const map = buildLineMap(prText, text, undefined, prLines);
    this.mappedDocuments.set(filePath, { headSha: pr.headSha, text, docVersion, map });
    if (map || latest?.map) this.deps.onChanged(filePath);
  }

  private cachedPrLines(headSha: string, filePath: string, prText: string): readonly string[] {
    if (this.prTextReadsHeadSha !== headSha) return splitLines(prText);
    let lines = this.prLinesCache.get(filePath);
    if (!lines) {
      lines = splitLines(prText);
      this.prLinesCache.set(filePath, lines);
    }
    return lines;
  }

  private isNoLongerHead(headSha: string): boolean {
    return this.deps.getPr()?.headSha !== headSha;
  }

  private dropMap(filePath: string, previous: MappedDocument | undefined): void {
    const hadEntry = this.mappedDocuments.delete(filePath);
    if (hadEntry && previous?.map) this.deps.onChanged(filePath);
  }

  private prText(pr: PrContext, filePath: string): Promise<string | undefined> {
    const reads = this.prTextReadsFor(pr.headSha);
    const existingRead = reads.get(filePath);
    if (existingRead) return existingRead;
    const generation = this.generation;
    const read: Promise<string | undefined> = this.deps.readPrText(pr, filePath).then(
      (text) => {
        if (generation === this.generation && this.prTextReads === reads) this.failedReads.delete(filePath);
        return text;
      },
      () => {
        if (generation === this.generation) this.forgetFailedReadLater(reads, filePath, read);
        return undefined;
      }
    );
    reads.set(filePath, read);
    return read;
  }

  private prTextReadsFor(headSha: string): PrTextReads {
    if (this.prTextReadsHeadSha !== headSha) {
      this.prTextReads = new Map();
      this.prLinesCache = new Map();
      this.failedReads.clear();
      this.prTextReadsHeadSha = headSha;
    }
    return this.prTextReads;
  }

  private forgetFailedReadLater(reads: PrTextReads, filePath: string, failedRead: Promise<string | undefined>): void {
    if (this.prTextReads === reads) this.failedReads.add(filePath);
    const retryDelayMs = this.deps.retryReadAfterMs ?? FAILED_PR_TEXT_RETRY_MS;
    const timer = setTimeout(() => {
      this.retryTimers.delete(timer);
      if (reads.get(filePath) === failedRead) {
        reads.delete(filePath);
        if (this.prTextReads === reads) this.failedReads.delete(filePath);
      }
    }, retryDelayMs);
    timer.unref?.();
    this.retryTimers.add(timer);
  }

  private currentMapFor(filePath: string): LineMap | undefined {
    const mapped = this.mappedDocuments.get(filePath);
    if (!mapped || mapped.headSha !== this.deps.getPr()?.headSha) return undefined;
    return mapped.map;
  }
}
