import { exec } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import { errorMessage } from '../core/errors';
import { carryLinks, linkByName } from '../core/callTree';
import { labelEntries, parseSavedLabels, type SavedLabel, type SavedLabels } from '../core/decisionLabels';
import { readFileAtGitRef, resolveGitDir } from '../core/gitCli';
import { prReviewKey } from '../core/reviewStore';
import { patternSymbols, type ExtractedSymbol } from '../core/symbolExtractor';
import { isFunctionKind } from '../core/decisionRows';
import type {
  AiDraftComment,
  LineRange,
  PrContext,
  PrWalkthroughGuideV1,
  TriageRange,
  WalkthroughPlan,
  WalkthroughUnit,
} from '../core/types';
import {
  buildAntigravityWalkthroughPrompt,
  buildWalkthroughPlan,
  parseWalkthroughGuide,
  serverSymbolsOf,
  spansOf,
} from '../core/walkthroughGuide';
import { CallLinkFinder } from './callLinks';
import { CodeLookup, UNAVAILABLE } from './codeLookup';
import type { PrLoader } from './prLoader';
import type { ReviewSession } from './reviewSession';
import {
  createFileSystemWatcherIfSupported,
  userSetting,
  writeClipboardIfSupported,
} from './vscodeCompat';

const execAsync = promisify(exec);
const CONCURRENT_FILE_READS = 8;
const CONCURRENT_LOOKUPS = 4;
const SERVER_STARTUP_RETRY_MS = 3_000;
// Only these are worth a second try when a server answers nothing.
const CODE_FILE = /\.(?:[cm]?[jt]sx?|go|rs|py|php|dart|java|kt|rb|cs|c|cc|cpp|h|hpp|swift|scala)$/i;
const MAX_SYMBOL_FILE_BYTES = 256 * 1024;
const AI_COMMAND_TIMEOUT_MS = 180_000;
const GUIDE_SUBDIR = 'pr-reviewer';

const fileCacheKey = (pr: PrContext, filePath: string) => `${pr.headSha}\0${filePath}`;

const sameText = (a: string | undefined, b: string | undefined) =>
  a?.replace(/\r\n/g, '\n') === b?.replace(/\r\n/g, '\n');

export interface HeadRows {
  /** Rows as the fixed rules alone would show them: no guide, no labels. */
  units: WalkthroughUnit[];
  textByFile: Map<string, string>;
  /** Every function and test block of each file, changed or not. */
  functionSpans: Map<string, LineRange[]>;
  /** Functions whose call lookup completed and found no other changed function. */
  callsNothing: Set<string>;
  /** Changed files whose head text could not be read: their rows are not to be sent. */
  unread: Set<string>;
}

export async function forEachLimited<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await work(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export function guideFilePathFor(gitDir: string, pullNumber: number): string {
  return path.join(gitDir, GUIDE_SUBDIR, `pr-${pullNumber}-guide.json`);
}

/** Decision-model labels sit beside the AI guide file, never in it. */
const labelsFileBeside = (guidePath: string, pullNumber: number) =>
  path.join(path.dirname(guidePath), `pr-${pullNumber}-decisions.json`);

async function readSavedLabels(file: string): Promise<SavedLabels | undefined> {
  const text = await readFile(file, 'utf8').catch(() => undefined);
  return text === undefined ? undefined : parseSavedLabels(text);
}

/** A branch or SHA made only of these means nothing to a shell, however the template quotes it. */
const PLAIN_REF = /^[\p{L}\p{M}\p{N}_./+@,=-]+$/u;
/** These run a command even inside double quotes. */
const RUNS_IN_QUOTES = /[$`]/;

function interpolateAiCommand(
  template: string,
  values: { prNumber: number; baseRef: string; headSha: string; guidePath: string; repoRoot: string }
): string {
  return template.replace(/\{(prNumber|baseRef|headSha|guidePath|repoRoot)\}/g, (placeholder, name) => {
    const value = String(values[name as keyof typeof values]);
    // Others name the branches. Paths are the user's own and keep their spaces, for the template to quote.
    const safe = name === 'guidePath' || name === 'repoRoot' ? !RUNS_IN_QUOTES.test(value) : PLAIN_REF.test(value);
    if (!safe) throw new Error(`not run: ${placeholder} has characters the shell would act on`);
    return value;
  });
}

export class WalkthroughController implements vscode.Disposable {
  private plan: WalkthroughPlan | undefined;
  private planKey: string | undefined;
  private planHeadSha: string | undefined;
  private guideMtimeMs: number | undefined;
  private cachedGuide: PrWalkthroughGuideV1 | undefined;
  private generation = 0;
  private readonly prTexts = new Map<string, string>();
  private readonly serverSymbols = new Map<string, ExtractedSymbol[]>();
  private readonly serverLinks = new Map<string, NonNullable<WalkthroughPlan['links']>>();
  // Outlives the plan: a rebuild of the same PR, new commits or not, stays nested while the calls are
  // looked up again.
  private lastLinked: WalkthroughPlan | undefined;
  private inFlight: Promise<WalkthroughPlan | undefined> | undefined;
  private watcher: vscode.FileSystemWatcher | undefined;
  private watchedPath: string | undefined;
  private gitDirByRepo = new Map<string, string>();
  private active = true;
  private unitsByFile = new Map<string, WalkthroughUnit[]>();
  private unitsById = new Map<string, WalkthroughUnit>();
  private draftsById = new Map<string, AiDraftComment>();

  constructor(
    private readonly session: ReviewSession,
    private readonly loader: PrLoader,
    private readonly onPlanUpdated: (previous: WalkthroughPlan | undefined) => void
  ) {
    this.session.onPrInvalidated(() => this.invalidate());
  }

  getPlan(): WalkthroughPlan | undefined {
    const pr = this.session.pr;
    if (!pr || !this.plan) return undefined;
    if (this.planKey !== prReviewKey(pr) || this.planHeadSha !== pr.headSha) return undefined;
    return this.plan;
  }

  getUnitById(unitId: string): WalkthroughUnit | undefined {
    if (!this.getPlan()) return undefined;
    return this.unitsById.get(unitId);
  }

  getUnitsForFile(filePath: string): readonly WalkthroughUnit[] {
    if (!this.getPlan()) return [];
    return this.unitsByFile.get(filePath) ?? [];
  }

  getTriageForLine(filePath: string, prLine: number): TriageRange | undefined {
    for (const unit of this.getUnitsForFile(filePath)) {
      for (const range of unit.triageRanges) {
        if (prLine >= range.startLine && prLine <= range.endLine) return range;
      }
    }
    return undefined;
  }

  getActiveDrafts(): readonly AiDraftComment[] {
    return this.getPlan()?.draftComments ?? [];
  }

  getDraftById(draftId: string): AiDraftComment | undefined {
    if (!this.getPlan()) return undefined;
    return this.draftsById.get(draftId);
  }

  async ensurePlan(
    options: { forceReload?: boolean; onlyIfGuidePresent?: boolean } = {}
  ): Promise<WalkthroughPlan | undefined> {
    const pr = this.session.pr;
    if (!pr) {
      this.clearPlan();
      return undefined;
    }
    const key = prReviewKey(pr);
    if (!options.forceReload && this.plan && this.planKey === key && this.planHeadSha === pr.headSha) {
      return this.plan;
    }
    if (this.inFlight && !options.forceReload) return this.inFlight;

    const gen = ++this.generation;
    const pending = this.computePlan(pr, gen, Boolean(options.onlyIfGuidePresent)).finally(() => {
      if (this.inFlight === pending) this.inFlight = undefined;
    });
    this.inFlight = pending;
    return pending;
  }

  /**
   * Rows built from the PR head, for what leaves the machine: text comes from git or GitHub, never from
   * disk, and language servers are asked only about files the editor holds unchanged.
   */
  async headRows(pr: PrContext, wanted: (unit: WalkthroughUnit) => boolean, stale: () => boolean): Promise<HeadRows> {
    const lookup = new CodeLookup(this.session, stale);
    const textByFile = new Map<string, string>();
    const symbolsByFile = new Map<string, readonly ExtractedSymbol[]>();
    const unread = new Set<string>();
    // "Calls no other changed function" needs every changed file as at the head, with its functions known.
    let claimable = true;
    const files = [...pr.files.values()].filter((file) => file.classification !== 'binary');
    await forEachLimited(files, CONCURRENT_FILE_READS, async ({ filePath, classification, changedLines }) => {
      if (stale()) return;
      const removed = classification === 'removed';
      const read = removed ? undefined : await this.session.readFileAtPrHead(pr, filePath).catch(() => undefined);
      // git keeps a byte order mark; the editor's text does not.
      const head = read?.replace(/^\uFEFF/, '');
      const open = await this.session.openFile(filePath).then((doc) => doc.getText(), () => undefined);
      const atHead = (removed || head !== undefined) && sameText(head, open);
      const tooLarge = head !== undefined && head.length > MAX_SYMBOL_FILE_BYTES;
      const functionsUnknown = tooLarge || classification === 'patch-omitted';
      if (!atHead || (functionsUnknown && CODE_FILE.test(filePath))) claimable = false;
      if (head === undefined && changedLines.size > 0) unread.add(filePath);
      if (head === undefined || changedLines.size === 0 || tooLarge) return;
      textByFile.set(filePath, head);
      if (!atHead) return;
      const rows = await lookup.functionRows(filePath);
      if (typeof rows !== 'string') symbolsByFile.set(filePath, rows);
    });

    const { units } = buildWalkthroughPlan(pr, { textByFile, symbolsByFile });
    const functionSpans = new Map<string, LineRange[]>();
    for (const [filePath, text] of textByFile) {
      const server = symbolsByFile.get(filePath);
      const symbols = serverSymbolsOf(filePath, text, server) ?? patternSymbols(filePath, text);
      functionSpans.set(filePath, [
        ...symbols.filter((symbol) => isFunctionKind(symbol.kind)),
        ...units.filter((u) => u.filePath === filePath && isFunctionKind(u.kind)).flatMap((u) => spansOf(u)),
      ]);
    }

    const callsNothing = new Set<string>();
    if (claimable) {
      const finder = new CallLinkFinder(this.session, lookup, units, textByFile);
      await forEachLimited(finder.callers.filter(wanted), CONCURRENT_LOOKUPS, async (caller) => {
        if (stale()) return;
        const found = await finder.linksFrom(caller).catch(() => undefined);
        if (found?.complete && found.links.every((link) => link.to === caller.id)) callsNothing.add(caller.id);
      });
    }
    return { units, textByFile, functionSpans, callsNothing, unread };
  }

  /** Decision-model labels saved for this head; labels made for another head do not count. */
  async savedLabels(pr: PrContext): Promise<SavedLabel[]> {
    const guidePath = await this.resolveGuidePath(pr);
    const saved = guidePath ? await readSavedLabels(labelsFileBeside(guidePath, pr.pullNumber)) : undefined;
    return saved?.headSha === pr.headSha ? saved.rows : [];
  }

  /** Saves the labels and redraws the walkthrough with them. */
  async saveLabels(pr: PrContext, rows: SavedLabel[]): Promise<void> {
    const guidePath = await this.resolveGuidePath(pr);
    if (!guidePath) throw new Error('No repository to save the labels in.');
    await mkdir(path.dirname(guidePath), { recursive: true });
    const saved: SavedLabels = { headSha: pr.headSha, rows };
    await writeFile(labelsFileBeside(guidePath, pr.pullNumber), JSON.stringify(saved, null, 2), 'utf8');
    const previous = this.plan;
    await this.ensurePlan({ forceReload: true });
    this.onPlanUpdated(previous);
  }

  rebuildWithCurrentDismissals(): void {
    const pr = this.session.pr;
    if (!pr || !this.plan || this.planKey !== prReviewKey(pr)) return;
    const dismissed = this.session.store.getDismissedAiDrafts(prReviewKey(pr));
    const draftComments = this.plan.draftComments.filter((draft) => !dismissed.has(draft.id));
    this.plan = { ...this.plan, draftComments };
    this.indexPlan(this.plan);
  }

  async triggerAiWalkthrough(): Promise<void> {
    await this.loader.ensureDetected({ allowInteractiveAuth: true });
    const pr = this.session.pr;
    if (!pr) {
      vscode.window.showInformationMessage('No open pull request is loaded for the current branch.');
      return;
    }
    const guidePath = await this.resolveGuidePath(pr);
    const repoRoot = this.session.rootOrWorkspace();
    if (guidePath) {
      await mkdir(path.dirname(guidePath), { recursive: true }).catch(() => undefined);
      this.ensureWatcher(guidePath);
    }
    const displayPath = guidePath && repoRoot ? path.relative(repoRoot, guidePath) : `.git/pr-reviewer/pr-${pr.pullNumber}-guide.json`;
    // User settings only: a checked-out branch must not choose a shell command.
    const aiCommand = userSetting('aiCommand');
    if (aiCommand && guidePath && repoRoot) {
      await this.runConfiguredAiCommand(aiCommand, pr, guidePath, repoRoot);
      return;
    }
    const prompt = buildAntigravityWalkthroughPrompt(pr, guidePath ?? displayPath);
    const copied = await writeClipboardIfSupported(prompt);
    if (copied) {
      vscode.window.showInformationMessage(
        `Copied AI walkthrough prompt for PR #${pr.pullNumber}. Paste into Antigravity IDE chat — the sidebar updates automatically when ${displayPath} is written.`
      );
    } else {
      vscode.window.showInformationMessage(
        `Write the PR #${pr.pullNumber} walkthrough guide JSON to ${displayPath} to update the sidebar.`
      );
    }
  }

  async copyFunctionPrompt(unit: WalkthroughUnit): Promise<void> {
    const pr = this.session.pr;
    const prLabel = pr ? `PR #${pr.pullNumber} (${pr.baseRef}...${pr.headSha.slice(0, 10)})` : 'this PR';
    const prompt = [
      `Explain ${unit.symbol} in ${unit.filePath} (lines ${unit.range.startLine}-${unit.range.endLine}) on ${prLabel}.`,
      `Current triage: ${unit.tier} — ${unit.reason}.`,
      `Check for edge cases, caller impact, and subtle bugs.`,
    ].join('\n');
    const copied = await writeClipboardIfSupported(prompt);
    if (copied) {
      vscode.window.showInformationMessage(`Copied AI question for ${unit.shortLabel} to clipboard.`);
    }
  }

  invalidate(): void {
    this.prTexts.clear();
    this.serverSymbols.clear();
    this.serverLinks.clear();
    this.generation++;
    this.inFlight = undefined;
    this.clearPlan();
    this.disposeWatcher();
  }

  suspend(): void {
    this.active = false;
    this.generation++;
    this.inFlight = undefined;
    this.disposeWatcher();
    this.clearPlan();
  }

  resume(): void {
    this.active = true;
    const pr = this.session.pr;
    if (!pr) return;
    void this.resolveGuidePath(pr).then((guidePath) => {
      if (this.active && guidePath) this.ensureWatcher(guidePath);
    });
  }

  dispose(): void {
    this.active = false;
    this.generation++;
    this.disposeWatcher();
    this.clearPlan();
    this.gitDirByRepo.clear();
  }

  private clearPlan(): void {
    this.plan = undefined;
    this.planKey = undefined;
    this.planHeadSha = undefined;
    this.guideMtimeMs = undefined;
    this.cachedGuide = undefined;
    this.unitsByFile.clear();
    this.unitsById.clear();
    this.draftsById.clear();
  }

  private indexPlan(plan: WalkthroughPlan): void {
    this.unitsByFile.clear();
    this.unitsById.clear();
    this.draftsById.clear();
    for (const unit of plan.units) {
      this.unitsById.set(unit.id, unit);
      const list = this.unitsByFile.get(unit.filePath) ?? [];
      list.push(unit);
      this.unitsByFile.set(unit.filePath, list);
    }
    for (const draft of plan.draftComments) {
      this.draftsById.set(draft.id, draft);
    }
  }

  private async computePlan(
    pr: PrContext,
    gen: number,
    onlyIfGuidePresent: boolean
  ): Promise<WalkthroughPlan | undefined> {
    const key = prReviewKey(pr);
    const guidePath = await this.resolveGuidePath(pr);
    if (gen !== this.generation || !this.active) return undefined;

    if (guidePath) this.ensureWatcher(guidePath);
    const guide = guidePath ? await this.readGuideIfPresent(guidePath) : undefined;
    if (gen !== this.generation || !this.active) return undefined;
    const labels = labelEntries(await this.savedLabels(pr));
    if (gen !== this.generation || !this.active) return undefined;
    // Saved labels count like a guide: enough to build the walkthrough and make it the default view.
    if (onlyIfGuidePresent && !guide && labels.length === 0) return undefined;

    const textByFile = await this.readPrTexts(pr);
    if (gen !== this.generation || !this.active) return undefined;

    const earlier = this.lastLinked?.prKey === key ? this.lastLinked : undefined;
    const build = (links?: WalkthroughPlan['links']): WalkthroughPlan => {
      const plan = buildWalkthroughPlan(pr, {
        guide,
        labels,
        textByFile,
        links,
        symbolsByFile: this.symbolsOf(pr),
        dismissedDraftIds: this.session.store.getDismissedAiDrafts(key),
      });
      return links || !earlier ? plan : { ...plan, links: carryLinks(earlier, plan.units) };
    };
    const plan = build();
    this.publish(pr, plan);
    void this.refine(pr, gen, textByFile, build);
    return plan;
  }

  private async resolveGuidePath(pr: PrContext): Promise<string | undefined> {
    const repoRoot = this.session.rootOrWorkspace();
    if (!repoRoot) return undefined;
    let gitDir = this.gitDirByRepo.get(repoRoot);
    if (!gitDir) {
      gitDir = await resolveGitDir(repoRoot).catch(() => path.join(repoRoot, '.git'));
      this.gitDirByRepo.set(repoRoot, gitDir);
    }
    return guideFilePathFor(gitDir, pr.pullNumber);
  }

  private async readGuideIfPresent(guidePath: string): Promise<PrWalkthroughGuideV1 | undefined> {
    try {
      const info = await stat(guidePath);
      if (this.guideMtimeMs === info.mtimeMs && this.cachedGuide) return this.cachedGuide;
      const raw = await readFile(guidePath, 'utf8');
      const parsed = parseWalkthroughGuide(raw);
      this.guideMtimeMs = info.mtimeMs;
      this.cachedGuide = parsed;
      return parsed;
    } catch {
      this.guideMtimeMs = undefined;
      this.cachedGuide = undefined;
      return undefined;
    }
  }

  /** Changed files as they are at the PR head, so symbol lines are PR line numbers. */
  private async readPrTexts(pr: PrContext): Promise<Map<string, string>> {
    const textByFile = new Map<string, string>();
    const repoRoot = this.session.rootOrWorkspace();
    if (!repoRoot) return textByFile;
    const files = [...pr.files.values()].filter((file) => file.changedLines.size > 0);
    await forEachLimited(files, CONCURRENT_FILE_READS, async ({ filePath }) => {
      const key = fileCacheKey(pr, filePath);
      let text = this.prTexts.get(key);
      if (text === undefined) {
        text = await readFileAtGitRef(repoRoot, [pr.headSha], filePath);
        // A file too big to read for symbols is not kept in memory either; '' remembers that.
        if (text !== undefined) this.prTexts.set(key, text.length <= MAX_SYMBOL_FILE_BYTES ? text : (text = ''));
      }
      // A head commit that is not fetched yet: the working copy is the next best thing.
      if (text === undefined) {
        const file = path.join(repoRoot, filePath);
        const size = await stat(file).then((found) => found.size, () => Infinity);
        if (size <= MAX_SYMBOL_FILE_BYTES) text = await readFile(file, 'utf8').catch(() => undefined);
      }
      if (text && text.length <= MAX_SYMBOL_FILE_BYTES) textByFile.set(filePath, text);
    });
    return textByFile;
  }

  private symbolsOf(pr: PrContext): Map<string, readonly ExtractedSymbol[]> {
    const symbols = new Map<string, readonly ExtractedSymbol[]>();
    for (const filePath of pr.files.keys()) {
      const rows = this.serverSymbols.get(fileCacheKey(pr, filePath));
      if (rows) symbols.set(filePath, rows);
    }
    return symbols;
  }

  /** After the first plan is shown: better rows from the language servers, then the calls between them. */
  private async refine(
    pr: PrContext,
    gen: number,
    textByFile: ReadonlyMap<string, string>,
    build: (links?: WalkthroughPlan['links']) => WalkthroughPlan
  ): Promise<void> {
    const stale = () => gen !== this.generation || !this.active;
    const lookup = new CodeLookup(this.session, stale);
    const republish = (plan: WalkthroughPlan) => {
      const previous = this.plan;
      this.publish(pr, plan);
      this.onPlanUpdated(previous);
    };
    try {
      let pending = [...textByFile.keys()].filter((filePath) => !this.serverSymbols.has(fileCacheKey(pr, filePath)));
      // Empty answers get one more go. The calls are looked up after that, once: a second round over
      // a busy server would replace good links.
      for (let attempt = 0; attempt < 2 && pending.length > 0; attempt++) {
        // A language with no answer at all is probably still starting; a lone quiet file is not.
        if (attempt > 0 && pending.some((filePath) => !this.hasSymbolsFor(pr, path.extname(filePath)))) {
          await new Promise((resolve) => setTimeout(resolve, SERVER_STARTUP_RETRY_MS));
        }
        const { answered, unanswered } = await this.lookUpSymbols(pr, lookup, pending, stale);
        if (stale()) return;
        pending = unanswered.filter((filePath) => CODE_FILE.test(filePath));
        if (answered) {
          // Links found without these rows are out of date.
          this.serverLinks.clear();
          republish(build());
        }
      }
      const links = await this.lookUpLinks(pr, lookup, build().units, textByFile, stale);
      if (!stale()) republish(build(links));
    } catch (error) {
      console.warn('PR Reviewer: looking up calls failed', error);
      // Never leave the header saying it is still looking.
      if (!stale()) republish(build(linkByName(build().units, textByFile)));
    }
  }

  private hasSymbolsFor(pr: PrContext, extension: string): boolean {
    return [...this.symbolsOf(pr).keys()].some((filePath) => path.extname(filePath) === extension);
  }

  private async lookUpSymbols(
    pr: PrContext,
    lookup: CodeLookup,
    files: readonly string[],
    stale: () => boolean
  ): Promise<{ answered: boolean; unanswered: string[] }> {
    const unanswered: string[] = [];
    let answered = false;
    await forEachLimited(files, CONCURRENT_LOOKUPS, async (filePath) => {
      if (stale()) return;
      const rows = await lookup.functionRows(filePath);
      if (stale()) return;
      if (rows === 'empty') unanswered.push(filePath);
      else if (rows !== UNAVAILABLE) {
        this.serverSymbols.set(fileCacheKey(pr, filePath), rows);
        answered = true;
      }
    });
    return { answered, unanswered };
  }

  private async lookUpLinks(
    pr: PrContext,
    lookup: CodeLookup,
    units: readonly WalkthroughUnit[],
    textByFile: ReadonlyMap<string, string>,
    stale: () => boolean
  ): Promise<NonNullable<WalkthroughPlan['links']>> {
    const finder = new CallLinkFinder(this.session, lookup, units, textByFile);
    const linksByCaller = new Map<string, NonNullable<WalkthroughPlan['links']>>();
    await forEachLimited(finder.callers, CONCURRENT_LOOKUPS, async (caller) => {
      if (stale()) return;
      const key = fileCacheKey(pr, caller.id);
      let links = this.serverLinks.get(key);
      if (!links) {
        // One caller's lookup failing must not cost the others their links.
        const found = await finder.linksFrom(caller).catch((error: unknown) => {
          console.warn(`PR Reviewer: looking up calls from ${caller.shortLabel} failed`, error);
          return { links: finder.byNameFrom(caller), complete: false };
        });
        links = found.links;
        // Only full answers are kept, so a later load asks the server again.
        if (found.complete && links.length > 0 && !stale()) this.serverLinks.set(key, links);
      }
      linksByCaller.set(caller.id, links);
    });
    // In file order, not in the order the answers came back.
    return finder.callers.flatMap((caller) => linksByCaller.get(caller.id) ?? []);
  }

  private publish(pr: PrContext, plan: WalkthroughPlan): void {
    this.plan = plan;
    this.planKey = prReviewKey(pr);
    this.planHeadSha = pr.headSha;
    if (!plan.findingCallers) this.lastLinked = plan;
    this.indexPlan(plan);
  }

  private ensureWatcher(guidePath: string): void {
    if (!this.active || this.watchedPath === guidePath) return;
    this.disposeWatcher();
    const watcher = createFileSystemWatcherIfSupported(guidePath);
    if (!watcher) return;
    const onGuideChanged = () => {
      if (!this.active) return;
      this.guideMtimeMs = undefined;
      void this.ensurePlan({ forceReload: true }).then(() => {
        if (this.active) this.onPlanUpdated(undefined);
      });
    };
    watcher.onDidCreate(onGuideChanged);
    watcher.onDidChange(onGuideChanged);
    watcher.onDidDelete(onGuideChanged);
    this.watcher = watcher;
    this.watchedPath = guidePath;
  }

  private disposeWatcher(): void {
    this.watcher?.dispose();
    this.watcher = undefined;
    this.watchedPath = undefined;
  }

  private async runConfiguredAiCommand(
    template: string,
    pr: PrContext,
    guidePath: string,
    repoRoot: string
  ): Promise<void> {
    const run = async () => {
      const cmd = interpolateAiCommand(template, {
        prNumber: pr.pullNumber,
        baseRef: pr.baseRef,
        headSha: pr.headSha,
        guidePath,
        repoRoot,
      });
      await execAsync(cmd, { cwd: repoRoot, timeout: AI_COMMAND_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
      this.guideMtimeMs = undefined;
      await this.ensurePlan({ forceReload: true });
      this.onPlanUpdated(undefined);
    };
    try {
      if (typeof vscode.window.withProgress === 'function') {
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `PR Review: Running AI walkthrough for PR #${pr.pullNumber}…` },
          run
        );
      } else {
        await run();
      }
      vscode.window.showInformationMessage(`Updated AI walkthrough for PR #${pr.pullNumber}.`);
    } catch (error) {
      vscode.window.showWarningMessage(`AI walkthrough command failed (${errorMessage(error)}).`);
    }
  }
}
