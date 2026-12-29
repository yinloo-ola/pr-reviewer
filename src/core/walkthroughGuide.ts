import * as path from 'node:path';
import { toPosixPath } from './diff';
import { intersectSortedRanges, mergeRanges, rangesOfLines, subtractSortedRanges } from './rangeMath';
import { prReviewKey } from './reviewStore';
import {
  analyzeIntraPrCalls,
  mapChangedRangesToSymbols,
  withTestBlocks,
  type ExtractedSymbol,
} from './symbolExtractor';
import { higherPriorityTier, mergeTierWithGuardrail, tierRank } from './triageRules';
import type {
  AiDraftComment,
  LineRange,
  PrContext,
  PrFileDiff,
  PrWalkthroughGuideUnitV1,
  PrWalkthroughGuideV1,
  PrWalkthroughShape,
  TriageRange,
  TriageTier,
  WalkthroughPlan,
  WalkthroughUnit,
} from './types';

const VALID_TIERS = new Set<string>(['must', 'review', 'skip']);
const VALID_SHAPES = new Set<string>(['flow', 'refactor', 'themes']);

function isFinitePositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function asTier(value: unknown): TriageTier | undefined {
  return typeof value === 'string' && VALID_TIERS.has(value) ? (value as TriageTier) : undefined;
}

function asConfidence(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.min(1, Math.max(0, value));
}

function sanitizeGuideUnit(raw: unknown): PrWalkthroughGuideUnitV1 | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.filePath !== 'string' || !obj.filePath.trim()) return undefined;
  if (typeof obj.symbol !== 'string' || !obj.symbol.trim()) return undefined;
  if (!isFinitePositiveInt(obj.startLine) || !isFinitePositiveInt(obj.endLine)) return undefined;
  const tier = asTier(obj.tier);
  if (!tier) return undefined;
  const startLine = Math.min(obj.startLine, obj.endLine);
  const endLine = Math.max(obj.startLine, obj.endLine);
  const confidence = asConfidence(obj.confidence);
  const ranges = Array.isArray(obj.ranges)
    ? obj.ranges
        .map((r) => {
          if (typeof r !== 'object' || r === null) return undefined;
          const rr = r as Record<string, unknown>;
          const rTier = asTier(rr.tier);
          if (!rTier || !isFinitePositiveInt(rr.startLine) || !isFinitePositiveInt(rr.endLine)) return undefined;
          const rStart = Math.min(rr.startLine, rr.endLine);
          const rEnd = Math.max(rr.startLine, rr.endLine);
          const rConf = asConfidence(rr.confidence);
          return {
            startLine: rStart,
            endLine: rEnd,
            tier: rTier,
            ...(rConf !== undefined ? { confidence: rConf } : {}),
            reason: typeof rr.reason === 'string' && rr.reason.trim() ? rr.reason.trim() : 'AI range triage',
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== undefined)
    : undefined;

  const related = Array.isArray(obj.related)
    ? obj.related.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).slice(0, 8)
    : undefined;

  return {
    ...(typeof obj.id === 'string' && obj.id.trim() ? { id: obj.id.trim() } : {}),
    filePath: toPosixPath(obj.filePath.trim()),
    symbol: obj.symbol.trim(),
    startLine,
    endLine,
    tier,
    ...(confidence !== undefined ? { confidence } : {}),
    reason: typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason.trim() : 'AI review unit',
    ...(typeof obj.detail === 'string' && obj.detail.trim() ? { detail: obj.detail.trim() } : {}),
    ...(obj.isMain === true ? { isMain: true } : {}),
    ...(related && related.length > 0 ? { related } : {}),
    ...(ranges && ranges.length > 0 ? { ranges } : {}),
  };
}

function sanitizeDraftComment(raw: unknown, index: number): AiDraftComment | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.filePath !== 'string' || !obj.filePath.trim()) return undefined;
  if (!isFinitePositiveInt(obj.line)) return undefined;
  if (typeof obj.body !== 'string' || !obj.body.trim()) return undefined;
  const severity = obj.severity === 'risk' || obj.severity === 'suggestion' ? obj.severity : undefined;
  return {
    id: typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : `ai-draft-${index + 1}`,
    filePath: toPosixPath(obj.filePath.trim()),
    line: obj.line,
    body: obj.body.trim(),
    ...(severity ? { severity } : {}),
  };
}

export function parseWalkthroughGuide(rawJson: string): PrWalkthroughGuideV1 | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return undefined;
  if (typeof obj.headSha !== 'string' || !obj.headSha.trim()) return undefined;
  if (!Array.isArray(obj.units)) return undefined;

  const units = obj.units
    .map(sanitizeGuideUnit)
    .filter((unit): unit is PrWalkthroughGuideUnitV1 => unit !== undefined);
  const draftComments = Array.isArray(obj.draftComments)
    ? obj.draftComments
        .map((draft, index) => sanitizeDraftComment(draft, index))
        .filter((draft): draft is AiDraftComment => draft !== undefined)
    : undefined;
  const shape = typeof obj.shape === 'string' && VALID_SHAPES.has(obj.shape) ? (obj.shape as PrWalkthroughShape) : undefined;

  return {
    schemaVersion: 1,
    headSha: obj.headSha.trim(),
    ...(shape ? { shape } : {}),
    ...(typeof obj.summary === 'string' && obj.summary.trim() ? { summary: obj.summary.trim() } : {}),
    units,
    ...(draftComments && draftComments.length > 0 ? { draftComments } : {}),
  };
}

function shortLabelOf(symbol: string): string {
  const dot = symbol.lastIndexOf('.');
  if (dot >= 0 && dot < symbol.length - 1) return symbol.slice(dot + 1);
  return symbol;
}

function overlappingRuleTriage(ruleTriage: readonly TriageRange[] | undefined, range: LineRange): TriageRange[] {
  if (!ruleTriage || ruleTriage.length === 0) return [];
  const matches: TriageRange[] = [];
  for (const rule of ruleTriage) {
    const startLine = Math.max(rule.startLine, range.startLine);
    const endLine = Math.min(rule.endLine, range.endLine);
    if (startLine <= endLine) matches.push({ ...rule, startLine, endLine });
  }
  return matches;
}

function highestRuleTier(rules: readonly TriageRange[]): TriageRange | undefined {
  let best: TriageRange | undefined;
  for (const rule of rules) {
    if (!best || tierRank(rule.tier) < tierRank(best.tier)) best = rule;
  }
  return best;
}

function buildSingleTriageRange(
  range: LineRange,
  ruleTriage: readonly TriageRange[] | undefined,
  aiTier: TriageTier | undefined,
  aiConfidence: number | undefined,
  aiReason: string | undefined
): TriageRange {
  const matchingRules = overlappingRuleTriage(ruleTriage, range);
  const bestRule = highestRuleTier(matchingRules);
  const tier = mergeTierWithGuardrail(bestRule?.tier, aiTier, aiConfidence);
  const ruleOverrodeAi = bestRule?.tier === 'must' && aiTier !== 'must';
  const calibratedUp = aiTier === 'skip' && tier !== 'skip';
  const reason = ruleOverrodeAi
    ? bestRule.reason
    : calibratedUp
      ? `${aiReason ?? 'AI triage'} (bumped to Review: confidence < 90%)`
      : (aiReason ?? bestRule?.reason ?? 'Changed code');
  const source = ruleOverrodeAi || !aiTier ? 'rule' : 'ai';
  return {
    ...range,
    tier,
    reason,
    source,
    ...(source === 'ai' && aiConfidence !== undefined ? { confidence: aiConfidence } : {}),
  };
}

function resolveUnitTriageRanges(
  changedRanges: readonly LineRange[],
  ruleTriage: readonly TriageRange[] | undefined,
  aiUnit?: PrWalkthroughGuideUnitV1
): TriageRange[] {
  const result: TriageRange[] = [];
  for (const changed of changedRanges) {
    const aiSubRanges = (aiUnit?.ranges ?? [])
      .map((sub) => {
        const startLine = Math.max(sub.startLine, changed.startLine);
        const endLine = Math.min(sub.endLine, changed.endLine);
        return startLine <= endLine ? { sub, span: { startLine, endLine } } : undefined;
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);

    if (aiSubRanges.length === 0) {
      result.push(
        buildSingleTriageRange(changed, ruleTriage, aiUnit?.tier, aiUnit?.confidence, aiUnit?.reason)
      );
      continue;
    }

    for (const { sub, span } of aiSubRanges) {
      result.push(
        buildSingleTriageRange(
          span,
          ruleTriage,
          sub.tier,
          sub.confidence ?? aiUnit?.confidence,
          sub.reason || aiUnit?.reason
        )
      );
    }

    const covered = mergeRanges(aiSubRanges.map((entry) => entry.span));
    for (const remainder of subtractSortedRanges([changed], covered)) {
      result.push(
        buildSingleTriageRange(remainder, ruleTriage, aiUnit?.tier, aiUnit?.confidence, aiUnit?.reason)
      );
    }
  }
  return result.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
}

function unitTierFromRanges(triageRanges: readonly TriageRange[], fallbackTier: TriageTier): TriageTier {
  if (triageRanges.length === 0) return fallbackTier;
  let best: TriageTier = 'skip';
  for (const range of triageRanges) best = higherPriorityTier(best, range.tier);
  return best;
}

function buildFallbackUnitsForFile(
  file: PrFileDiff,
  remainingChanged: readonly LineRange[],
  textByFile: ReadonlyMap<string, string>,
  serverRows: readonly ExtractedSymbol[] | undefined
): WalkthroughUnit[] {
  const baseName = path.posix.basename(file.filePath);
  if (remainingChanged.length === 0) {
    const rule = file.ruleTriage?.[0];
    const tier: TriageTier = rule?.tier ?? (file.classification === 'renamed' || file.classification === 'binary' ? 'skip' : 'review');
    return [
      {
        id: `rule:${file.filePath}:whole`,
        filePath: file.filePath,
        symbol: `${baseName} (${file.classification})`,
        shortLabel: `${baseName} (${file.classification})`,
        range: { startLine: 1, endLine: 1 },
        changedRanges: [],
        tier,
        reason: rule?.reason ?? `File ${file.classification}`,
        source: 'rule',
        triageRanges: rule ? [rule] : [],
      },
    ];
  }

  const text = textByFile.get(file.filePath);
  if (!text) {
    return remainingChanged.map((range) => {
      const triageRanges = resolveUnitTriageRanges([range], file.ruleTriage);
      const primary = triageRanges[0];
      const span = range.startLine === range.endLine ? `L${range.startLine}` : `L${range.startLine}–${range.endLine}`;
      return {
        id: `rule:${file.filePath}:${range.startLine}-${range.endLine}`,
        filePath: file.filePath,
        symbol: `${baseName} (${span})`,
        shortLabel: `${baseName} (${span})`,
        range,
        changedRanges: [range],
        tier: primary?.tier ?? 'review',
        reason: primary?.reason ?? 'Changed lines',
        source: 'rule',
        triageRanges,
      };
    });
  }

  // A server that lists no function (a types-only file) leaves the patterns in charge.
  const symbols = serverRows?.length ? withTestBlocks(file.filePath, text, serverRows) : undefined;
  const mapped = mapChangedRangesToSymbols(file.filePath, text, remainingChanged, symbols);
  const seenLabels = new Map<string, number>();
  return mapped.map((entry): WalkthroughUnit => {
    const repeat = seenLabels.get(entry.shortLabel) ?? 0;
    seenLabels.set(entry.shortLabel, repeat + 1);
    let triageRanges = resolveUnitTriageRanges(entry.changedRanges, file.ruleTriage);
    const isImports = entry.kind === 'imports';
    if (isImports && !triageRanges.some((range) => range.tier === 'must')) {
      triageRanges = triageRanges.map((range) => ({ ...range, tier: 'skip', reason: 'Import-only change' }));
    }
    const tier = unitTierFromRanges(triageRanges, isImports ? 'skip' : 'review');
    const primary = triageRanges.find((r) => r.tier === tier) ?? triageRanges[0];
    return {
      // Named, not numbered, so a row stays selected when better symbols move its lines.
      id: `sym:${file.filePath}:${entry.shortLabel}${repeat > 0 ? `#${repeat}` : ''}`,
      filePath: file.filePath,
      symbol: entry.symbol,
      shortLabel: entry.shortLabel,
      range: entry.range,
      spans: entry.spans,
      kind: entry.kind,
      changedRanges: entry.changedRanges,
      tier,
      reason: primary?.reason ?? (isImports ? 'Import-only change' : 'Updated symbol'),
      source: 'rule',
      triageRanges,
    };
  });
}


export const spansOf = (unit: WalkthroughUnit): readonly LineRange[] => unit.spans ?? [unit.range];

export const coversLine = (unit: WalkthroughUnit, line: number): boolean =>
  spansOf(unit).some((span) => line >= span.startLine && line <= span.endLine);

const bareName = (unit: WalkthroughUnit) => unit.shortLabel.replace(/\(\)$/, '').split(/[.)]/).pop();

/** The row for the same function after the plan was rebuilt: same file, overlapping lines, same name first. */
export function counterpartOf(
  unit: WalkthroughUnit,
  units: readonly WalkthroughUnit[]
): WalkthroughUnit | undefined {
  const overlap = (other: WalkthroughUnit) =>
    Math.min(unit.range.endLine, other.range.endLine) - Math.max(unit.range.startLine, other.range.startLine) + 1;
  const near = units.filter((other) => other.filePath === unit.filePath && overlap(other) > 0);
  near.sort((a, b) => Number(bareName(b) === bareName(unit)) - Number(bareName(a) === bareName(unit)) || overlap(b) - overlap(a));
  return near[0];
}

export interface BuildWalkthroughOptions {
  guide?: PrWalkthroughGuideV1;
  textByFile?: ReadonlyMap<string, string>;
  /** Function rows from language servers; files without an entry use the built-in patterns. */
  symbolsByFile?: ReadonlyMap<string, readonly ExtractedSymbol[]>;
  dismissedDraftIds?: ReadonlySet<string>;
}

export function buildWalkthroughPlan(pr: PrContext, options: BuildWalkthroughOptions = {}): WalkthroughPlan {
  const prKey = prReviewKey(pr);
  const textByFile = options.textByFile ?? new Map<string, string>();
  const guide = options.guide;
  const guideStale = Boolean(guide && guide.headSha !== pr.headSha);
  const units: WalkthroughUnit[] = [];
  const coveredSpansByFile = new Map<string, LineRange[]>();
  const seenUnitIds = new Set<string>();

  if (guide) {
    for (const aiUnit of guide.units) {
      const prFile = pr.files.get(aiUnit.filePath);
      if (!prFile) continue;
      const allChanged = rangesOfLines(prFile.changedLines);
      const unitSpan: LineRange = { startLine: aiUnit.startLine, endLine: aiUnit.endLine };
      const overlap = intersectSortedRanges(allChanged, [unitSpan]);
      if (allChanged.length > 0 && overlap.length === 0) continue;

      const triageRanges = resolveUnitTriageRanges(overlap, prFile.ruleTriage, aiUnit);
      const bestRule = highestRuleTier(overlappingRuleTriage(prFile.ruleTriage, unitSpan));
      const fallbackTier = mergeTierWithGuardrail(bestRule?.tier, aiUnit.tier, aiUnit.confidence);
      const tier = unitTierFromRanges(triageRanges, fallbackTier);
      const ruleOverrode = bestRule?.tier === 'must' && aiUnit.tier !== 'must';
      const baseId = aiUnit.id ?? `ai:${aiUnit.filePath}:${aiUnit.startLine}-${aiUnit.endLine}`;
      const id = seenUnitIds.has(baseId) ? `${baseId}#${units.length}` : baseId;
      seenUnitIds.add(id);

      units.push({
        id,
        filePath: aiUnit.filePath,
        symbol: aiUnit.symbol,
        shortLabel: shortLabelOf(aiUnit.symbol),
        range: unitSpan,
        changedRanges: overlap,
        tier,
        reason: ruleOverrode ? bestRule.reason : aiUnit.reason,
        ...(aiUnit.detail ? { detail: aiUnit.detail } : {}),
        source: ruleOverrode ? 'rule' : 'ai',
        ...(aiUnit.confidence !== undefined ? { confidence: aiUnit.confidence } : {}),
        ...(aiUnit.isMain ? { isMain: true } : {}),
        ...(aiUnit.related ? { related: aiUnit.related } : {}),
        triageRanges,
        ...(guideStale ? { isStale: true } : {}),
      });

      const spans = coveredSpansByFile.get(aiUnit.filePath) ?? [];
      spans.push(unitSpan);
      coveredSpansByFile.set(aiUnit.filePath, spans);
    }
  }

  // Always cover every PR file / changed range not included in the AI guide.
  const fallbackUnits: WalkthroughUnit[] = [];
  for (const file of pr.files.values()) {
    const allChanged = rangesOfLines(file.changedLines);
    const covered = coveredSpansByFile.get(file.filePath) ?? [];
    if (allChanged.length === 0 && covered.length > 0) continue;
    const remaining = subtractSortedRanges(allChanged, mergeRanges(covered));
    if (allChanged.length > 0 && remaining.length === 0) continue;
    const serverRows = options.symbolsByFile?.get(file.filePath);
    fallbackUnits.push(...buildFallbackUnitsForFile(file, remaining, textByFile, serverRows));
  }

  if (!guide && fallbackUnits.length > 0) {
    const callInfo = analyzeIntraPrCalls(fallbackUnits, textByFile);
    const labelById = new Map(fallbackUnits.map((u) => [u.id, u.shortLabel]));
    for (const unit of fallbackUnits) {
      const info = callInfo.get(unit.id);
      if (!info) continue;
      const related = [...info.calledBy, ...info.calls]
        .map((id) => labelById.get(id))
        .filter((name): name is string => Boolean(name));
      if (related.length > 0) unit.related = [...new Set(related)].slice(0, 6);
      if (info.isSharedTarget) {
        unit.isMain = true;
        unit.tier = 'must';
        unit.reason = `Shared target · called by ${info.calledBy.length} changed functions`;
        unit.triageRanges = unit.triageRanges.map((r) => ({ ...r, tier: 'must', reason: unit.reason }));
      } else if (info.isCallRoot) {
        unit.isMain = true;
        if (unit.tier === 'review') {
          unit.reason = `Entry candidate · calls ${info.calls.length} changed functions`;
        }
      }
    }
  }

  const allUnits = [...units, ...fallbackUnits];
  // Within each tier, keep main entry/abstraction first while preserving reading order.
  allUnits.sort((a, b) => {
    const tierDiff = tierRank(a.tier) - tierRank(b.tier);
    if (tierDiff !== 0) return tierDiff;
    if (Boolean(a.isMain) !== Boolean(b.isMain)) return a.isMain ? -1 : 1;
    return 0;
  });

  const dismissed = options.dismissedDraftIds ?? new Set<string>();
  const draftComments = (guide?.draftComments ?? []).filter((draft) => {
    if (dismissed.has(draft.id)) return false;
    const prFile = pr.files.get(draft.filePath);
    return Boolean(prFile && prFile.commentableLines.has(draft.line));
  });

  return {
    prKey,
    headSha: pr.headSha,
    source: guide && units.length > 0 ? 'ai' : 'rules',
    ...(guide?.shape ? { shape: guide.shape } : {}),
    ...(guide?.summary ? { summary: guide.summary } : {}),
    ...(guideStale ? { guideStale: true } : {}),
    units: allUnits,
    draftComments,
  };
}

export function buildAntigravityWalkthroughPrompt(pr: PrContext, guidePath: string): string {
  const fileCount = pr.files.size;
  return [
    `Analyze GitHub PR #${pr.pullNumber} ("${pr.title}") on ${pr.owner}/${pr.repo} (${pr.baseRef}...${pr.headSha.slice(0, 10)}, ${fileCount} files).`,
    `Inspect the diff and codebase context, then write a JSON walkthrough guide to:`,
    `  ${guidePath}`,
    '',
    'Rules:',
    '1. Classify shape as "flow" (vertical feature/bugfix), "refactor" (horizontal extraction/rename — do NOT invent an entry point; mark shared abstraction and behavioral deviations as "must" and mechanical swaps as "skip"), or "themes".',
    '2. Group every changed function/range into ordered units with tier: "must" | "review" | "skip", a calibrated confidence (0..1), and a concise 1-line reason. Only assign "skip" when confidence >= 0.90 and there is zero behavioral impact.',
    '3. Include draftComments only for real bugs, edge cases, or refactor deviations (never post anything to GitHub).',
    '',
    'JSON schema (schemaVersion: 1):',
    JSON.stringify(
      {
        schemaVersion: 1,
        headSha: pr.headSha,
        shape: 'flow',
        summary: '1-sentence PR summary',
        units: [
          {
            filePath: 'src/example.ts',
            symbol: 'ClassName.methodName()',
            startLine: 10,
            endLine: 40,
            tier: 'must',
            confidence: 0.92,
            isMain: true,
            reason: '1-line reason for this tier',
            detail: 'Short explanation of what changed and what to verify',
            related: ['helperFn()'],
            ranges: [{ startLine: 20, endLine: 30, tier: 'must', confidence: 0.92, reason: 'Sub-range reason' }],
          },
        ],
        draftComments: [
          { id: 'draft-1', filePath: 'src/example.ts', line: 25, severity: 'risk', body: 'Concrete issue or question' },
        ],
      },
      null,
      2
    ),
  ].join('\n');
}
