import * as path from 'node:path';
import { nameOf } from './callTree';
import { toPosixPath } from './diff';
import { intersectSortedRanges, mergeRanges, rangesOfLines, subtractSortedRanges } from './rangeMath';
import { prReviewKey } from './reviewStore';
import {
  mapChangedRangesToSymbols,
  withTestBlocks,
  type ExtractedSymbol,
} from './symbolExtractor';
import { higherPriorityTier, mergeTierWithGuardrail, SENSITIVE_FILE_REASON, tierRank } from './triageRules';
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

const entryTier = (entry: { tier: TriageTier; confidence?: number }) => mergeTierWithGuardrail(undefined, entry.tier, entry.confidence);

/** Each entry's priority goes on its own lines, the most serious first; other lines keep the rules'. */
function resolveUnitTriageRanges(
  changedRanges: readonly LineRange[],
  ruleTriage: readonly TriageRange[] | undefined,
  entries: readonly PrWalkthroughGuideUnitV1[] = []
): TriageRange[] {
  const claims = entries
    .flatMap((entry) => {
      const sub = (entry.ranges ?? []).map((range) => ({
        span: { startLine: range.startLine, endLine: range.endLine },
        tier: range.tier,
        confidence: range.confidence ?? entry.confidence,
        reason: range.reason || entry.reason,
      }));
      const rest = subtractSortedRanges(
        [{ startLine: entry.startLine, endLine: entry.endLine }],
        mergeRanges(sub.map((claim) => claim.span))
      ).map((span) => ({ span, tier: entry.tier, confidence: entry.confidence, reason: entry.reason }));
      return [...sub, ...rest];
    })
    .sort((a, b) => tierRank(entryTier(a)) - tierRank(entryTier(b)));

  const result: TriageRange[] = [];
  let open = [...changedRanges];
  for (const claim of claims) {
    const hit = intersectSortedRanges(open, [claim.span]);
    for (const span of hit) {
      result.push(buildSingleTriageRange(span, ruleTriage, claim.tier, claim.confidence, claim.reason));
    }
    open = subtractSortedRanges(open, mergeRanges(hit));
  }
  for (const span of open) result.push(buildSingleTriageRange(span, ruleTriage, undefined, undefined, undefined));
  return result.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
}

const touches = (entry: PrWalkthroughGuideUnitV1, spans: readonly LineRange[]) =>
  intersectSortedRanges(spans, [{ startLine: entry.startLine, endLine: entry.endLine }]).length > 0;

/** Shows the entries on a row; `entries` are most serious first. */
function withNotes(
  unit: WalkthroughUnit,
  entries: readonly PrWalkthroughGuideUnitV1[],
  stale: boolean
): WalkthroughUnit {
  const top = entries[0];
  if (!top) return unit;
  // A deterministic Must review that the guide ranked lower keeps its own reason.
  const ruleKept = unit.tier === 'must' && entryTier(top) !== 'must';
  const details = [...new Set(entries.flatMap((entry) => entry.detail ?? []))];
  const related = [...new Set(entries.flatMap((entry) => entry.related ?? []))];
  const risks = entries.flatMap((entry) => entry.risk ?? []);
  return {
    ...unit,
    // Outside functions a note counts even when it points at a line the PR left alone.
    ...(unit.kind === 'function' || unit.kind === 'method'
      ? {}
      : { tier: higherPriorityTier(unit.tier, entryTier(top)) }),
    reason: ruleKept ? unit.reason : top.reason,
    notes: [...new Set(entries.map((entry) => entry.reason))],
    ...(details.length > 0 ? { detail: details.join('\n\n') } : {}),
    source: ruleKept ? 'rule' : 'ai',
    ...(top.confidence !== undefined ? { confidence: top.confidence } : {}),
    ...(entries.some((entry) => entry.isMain) ? { isMain: true } : {}),
    ...(related.length > 0 ? { related } : {}),
    ...(risks.length > 0 ? { risk: Math.max(...risks) } : {}),
    ...(stale ? { isStale: true } : {}),
  };
}

function unitTierFromRanges(triageRanges: readonly TriageRange[], fallbackTier: TriageTier): TriageTier {
  if (triageRanges.length === 0) return fallbackTier;
  let best: TriageTier = 'skip';
  for (const range of triageRanges) best = higherPriorityTier(best, range.tier);
  return best;
}

/** A server's symbols for a file, with its test blocks; `undefined` leaves the patterns in charge. */
export function serverSymbolsOf(
  filePath: string,
  text: string,
  serverRows: readonly ExtractedSymbol[] | undefined
): ExtractedSymbol[] | undefined {
  // A server that lists no function (a types-only file) says nothing.
  return serverRows?.length ? withTestBlocks(filePath, text, serverRows) : undefined;
}

function buildRowsForFile(
  file: PrFileDiff,
  changed: readonly LineRange[],
  textByFile: ReadonlyMap<string, string>,
  serverRows: readonly ExtractedSymbol[] | undefined,
  entries: readonly PrWalkthroughGuideUnitV1[]
): WalkthroughUnit[] {
  const baseName = path.posix.basename(file.filePath);
  if (changed.length === 0) {
    const rule = file.ruleTriage?.[0];
    const top = entries[0];
    const tier: TriageTier = top
      ? mergeTierWithGuardrail(rule?.tier, top.tier, top.confidence)
      : (rule?.tier ?? (file.classification === 'renamed' || file.classification === 'binary' ? 'skip' : 'review'));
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
    return changed.map((range) => {
      const triageRanges = resolveUnitTriageRanges(
        [range],
        file.ruleTriage,
        entries.filter((entry) => touches(entry, [range]))
      );
      const primary = triageRanges[0];
      const span = range.startLine === range.endLine ? `L${range.startLine}` : `L${range.startLine}–${range.endLine}`;
      return {
        id: `rule:${file.filePath}:${range.startLine}-${range.endLine}`,
        filePath: file.filePath,
        symbol: `${baseName} (${span})`,
        shortLabel: `${baseName} (${span})`,
        range,
        changedRanges: [range],
        tier: unitTierFromRanges(triageRanges, 'review'),
        reason: primary?.reason ?? 'Changed lines',
        source: 'rule',
        triageRanges,
      };
    });
  }

  const symbols = serverSymbolsOf(file.filePath, text, serverRows);
  const mapped = mapChangedRangesToSymbols(file.filePath, text, changed, symbols);
  const seenLabels = new Map<string, number>();
  return mapped.map((entry): WalkthroughUnit => {
    const repeat = seenLabels.get(entry.shortLabel) ?? 0;
    seenLabels.set(entry.shortLabel, repeat + 1);
    const isImports = entry.kind === 'imports';
    let triageRanges = resolveUnitTriageRanges(
      entry.changedRanges,
      // A sensitive file name says nothing about its import lines.
      isImports ? file.ruleTriage?.filter((rule) => rule.reason !== SENSITIVE_FILE_REASON) : file.ruleTriage,
      entries.filter((guided) => touches(guided, entry.spans))
    );
    if (isImports) {
      triageRanges = triageRanges.map((range) =>
        range.source === 'rule' && range.tier !== 'must' ? { ...range, tier: 'skip', reason: 'Import-only change' } : range
      );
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


/** The row for the same function after the plan was rebuilt: same file, overlapping lines, same name first. */
export function counterpartOf(
  unit: WalkthroughUnit,
  units: readonly WalkthroughUnit[]
): WalkthroughUnit | undefined {
  const overlap = (other: WalkthroughUnit) =>
    Math.min(unit.range.endLine, other.range.endLine) - Math.max(unit.range.startLine, other.range.startLine) + 1;
  const near = units.filter((other) => other.filePath === unit.filePath && overlap(other) > 0);
  near.sort((a, b) => Number(nameOf(b) === nameOf(unit)) - Number(nameOf(a) === nameOf(unit)) || overlap(b) - overlap(a));
  return near[0];
}

export interface BuildWalkthroughOptions {
  guide?: PrWalkthroughGuideV1;
  textByFile?: ReadonlyMap<string, string>;
  /** Function rows from language servers; files without an entry use the built-in patterns. */
  symbolsByFile?: ReadonlyMap<string, readonly ExtractedSymbol[]>;
  /** Calls between changed functions; leave out while they are still being looked up. */
  links?: WalkthroughPlan['links'];
  dismissedDraftIds?: ReadonlySet<string>;
  /** Decision-model labels: notes on existing rows only, never a row or a stale mark of their own. */
  labels?: readonly PrWalkthroughGuideUnitV1[];
}

export function buildWalkthroughPlan(pr: PrContext, options: BuildWalkthroughOptions = {}): WalkthroughPlan {
  const prKey = prReviewKey(pr);
  const textByFile = options.textByFile ?? new Map<string, string>();
  const guide = options.guide;
  const guideStale = Boolean(guide && guide.headSha !== pr.headSha);
  const allUnits: WalkthroughUnit[] = [];
  const seenUnitIds = new Set<string>();
  let noted = 0;

  // The rows always come from the code; guide entries are attached to the rows they touch.
  for (const file of pr.files.values()) {
    const guided = new Set(guide?.units);
    const entries = [...guided, ...(options.labels ?? [])]
      .filter((entry) => entry.filePath === file.filePath)
      .sort((a, b) => tierRank(entryTier(a)) - tierRank(entryTier(b)));
    const changed = rangesOfLines(file.changedLines);
    const rows = buildRowsForFile(
      file,
      changed,
      textByFile,
      options.symbolsByFile?.get(file.filePath),
      entries
    );
    const placed = new Set<PrWalkthroughGuideUnitV1>();
    // An outdated note's lines may have drifted: if it covers changed lines, a row it merely brushes is not its subject.
    const drifted = new Set(
      guideStale
        ? entries.filter((entry) => guided.has(entry) && rows.some((row) => touches(entry, row.changedRanges)))
        : []
    );
    for (const row of rows) {
      const here =
        changed.length === 0
          ? entries
          : entries.filter((entry) => touches(entry, drifted.has(entry) ? row.changedRanges : spansOf(row)));
      for (const entry of here) placed.add(entry);
      if (here.length > 0) noted++;
      allUnits.push(withNotes(row, here, guideStale && here.some((entry) => guided.has(entry))));
    }

    // A note on code the PR does not change gets a row of its own.
    for (const entry of entries) {
      if (placed.has(entry) || !guided.has(entry)) continue;
      const span: LineRange = { startLine: entry.startLine, endLine: entry.endLine };
      const rule = highestRuleTier(overlappingRuleTriage(file.ruleTriage, span));
      const baseId = entry.id ?? `ai:${entry.filePath}:${entry.startLine}-${entry.endLine}`;
      const id = seenUnitIds.has(baseId) ? `${baseId}#${allUnits.length}` : baseId;
      seenUnitIds.add(id);
      noted++;
      allUnits.push(
        withNotes(
          {
            id,
            filePath: entry.filePath,
            symbol: entry.symbol,
            shortLabel: shortLabelOf(entry.symbol),
            range: span,
            changedRanges: [],
            noteLines: span,
            tier: mergeTierWithGuardrail(rule?.tier, entry.tier, entry.confidence),
            reason: rule?.reason ?? entry.reason,
            source: 'rule',
            triageRanges: [],
          },
          [entry],
          guideStale
        )
      );
    }
  }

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
    source: noted > 0 ? 'ai' : 'rules',
    ...(guide?.shape ? { shape: guide.shape } : {}),
    ...(guide?.summary ? { summary: guide.summary } : {}),
    ...(guideStale ? { guideStale: true } : {}),
    units: allUnits,
    ...(options.links ? { links: options.links } : { findingCallers: true }),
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
