import { exec } from 'node:child_process';
import { mkdir, readFile, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import { errorMessage } from '../core/errors';
import { resolveGitDir } from '../core/gitCli';
import { prReviewKey } from '../core/reviewStore';
import type {
  AiDraftComment,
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
} from '../core/walkthroughGuide';
import type { PrLoader } from './prLoader';
import type { ReviewSession } from './reviewSession';
import {
  createFileSystemWatcherIfSupported,
  partialWorkspaceApi,
  writeClipboardIfSupported,
} from './vscodeCompat';

const execAsync = promisify(exec);
const MAX_SYMBOL_READ_FILES = 60;
const MAX_SYMBOL_FILE_BYTES = 256 * 1024;
const AI_COMMAND_TIMEOUT_MS = 180_000;
const GUIDE_SUBDIR = 'pr-reviewer';

export function guideFilePathFor(gitDir: string, pullNumber: number): string {
  return path.join(gitDir, GUIDE_SUBDIR, `pr-${pullNumber}-guide.json`);
}

function interpolateAiCommand(
  template: string,
  values: { prNumber: number; baseRef: string; headSha: string; guidePath: string; repoRoot: string }
): string {
  return template
    .replace(/\{prNumber\}/g, String(values.prNumber))
    .replace(/\{baseRef\}/g, values.baseRef)
    .replace(/\{headSha\}/g, values.headSha)
    .replace(/\{guidePath\}/g, values.guidePath)
    .replace(/\{repoRoot\}/g, values.repoRoot);
}

export class WalkthroughController implements vscode.Disposable {
  private plan: WalkthroughPlan | undefined;
  private planKey: string | undefined;
  private planHeadSha: string | undefined;
  private guideMtimeMs: number | undefined;
  private cachedGuide: PrWalkthroughGuideV1 | undefined;
  private generation = 0;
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
    private readonly onPlanUpdated: () => void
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
    const aiCommand = this.configuredAiCommand();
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
    if (onlyIfGuidePresent && !guide) return undefined;

    const textByFile = await this.readChangedFilesForSymbols(pr, guide);
    if (gen !== this.generation || !this.active) return undefined;

    const dismissedDraftIds = this.session.store.getDismissedAiDrafts(key);
    const plan = buildWalkthroughPlan(pr, { guide, textByFile, dismissedDraftIds });
    if (gen !== this.generation || !this.active) return undefined;

    this.plan = plan;
    this.planKey = key;
    this.planHeadSha = pr.headSha;
    this.indexPlan(plan);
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

  private async readChangedFilesForSymbols(
    pr: PrContext,
    guide: PrWalkthroughGuideV1 | undefined
  ): Promise<Map<string, string>> {
    const textByFile = new Map<string, string>();
    const repoRoot = this.session.rootOrWorkspace();
    const coveredByGuide = new Set(guide?.units.map((u) => u.filePath) ?? []);
    let readCount = 0;

    for (const file of pr.files.values()) {
      if (file.changedLines.size === 0 || coveredByGuide.has(file.filePath)) continue;
      if (readCount >= MAX_SYMBOL_READ_FILES) break;
      const openDoc = this.session.openDocumentFor(file.filePath);
      if (openDoc) {
        textByFile.set(file.filePath, openDoc.getText());
        readCount++;
        continue;
      }
      if (!repoRoot) continue;
      const fullPath = path.join(repoRoot, file.filePath);
      try {
        const fileStat = await stat(fullPath);
        if (fileStat.size > MAX_SYMBOL_FILE_BYTES) continue;
        textByFile.set(file.filePath, await readFile(fullPath, 'utf8'));
        readCount++;
      } catch {
        // Missing or unreadable file falls back to raw range units.
      }
    }
    return textByFile;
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
        if (this.active) this.onPlanUpdated();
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

  private configuredAiCommand(): string {
    const workspaceApi = partialWorkspaceApi();
    if (typeof workspaceApi.getConfiguration !== 'function') return '';
    return workspaceApi.getConfiguration('prReview').get<string>('aiCommand', '').trim();
  }

  private async runConfiguredAiCommand(
    template: string,
    pr: PrContext,
    guidePath: string,
    repoRoot: string
  ): Promise<void> {
    const cmd = interpolateAiCommand(template, {
      prNumber: pr.pullNumber,
      baseRef: pr.baseRef,
      headSha: pr.headSha,
      guidePath,
      repoRoot,
    });
    const run = async () => {
      await execAsync(cmd, { cwd: repoRoot, timeout: AI_COMMAND_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
      this.guideMtimeMs = undefined;
      await this.ensurePlan({ forceReload: true });
      this.onPlanUpdated();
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
