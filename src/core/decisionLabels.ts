import { mergeRanges, subtractSortedRanges } from './rangeMath';
import type { LineRange, PrWalkthroughGuideUnitV1, TriageTier } from './types';

/** What the model said about one row's changed lines. */
export interface SavedLabel {
  filePath: string;
  name: string;
  changedRanges: LineRange[];
  tier: TriageTier;
  probability: number;
  risk: number;
}

export interface SavedLabels {
  headSha: string;
  rows: SavedLabel[];
}

const isLine = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1;
const isAmount = (value: unknown, max: number): value is number =>
  typeof value === 'number' && value >= 0 && value <= max;

function isSavedLabel(raw: any): raw is SavedLabel {
  return (
    typeof raw?.filePath === 'string' &&
    typeof raw.name === 'string' &&
    (raw.tier === 'must' || raw.tier === 'review' || raw.tier === 'skip') &&
    isAmount(raw.probability, 1) &&
    isAmount(raw.risk, 4) &&
    Array.isArray(raw.changedRanges) &&
    raw.changedRanges.every((r: any) => isLine(r?.startLine) && isLine(r?.endLine) && r.startLine <= r.endLine)
  );
}

export function parseSavedLabels(text: string): SavedLabels | undefined {
  try {
    const raw = JSON.parse(text);
    if (typeof raw?.headSha !== 'string' || !Array.isArray(raw.rows)) return undefined;
    return { headSha: raw.headSha, rows: raw.rows.filter(isSavedLabel) };
  } catch {
    return undefined;
  }
}

/** The old labels without the lines that were sent again, then the new ones. */
export function replaceLabels(
  old: readonly SavedLabel[],
  sent: readonly { filePath: string; changedRanges: readonly LineRange[] }[],
  added: readonly SavedLabel[]
): SavedLabel[] {
  const kept = old.flatMap((label) => {
    const resent = sent.filter((row) => row.filePath === label.filePath).flatMap((row) => row.changedRanges);
    const changedRanges = subtractSortedRanges(mergeRanges(label.changedRanges), mergeRanges(resent));
    return changedRanges.length > 0 ? [{ ...label, changedRanges }] : [];
  });
  return [...kept, ...added];
}

/** Labels as guide notes, one per changed range: a label never reaches the lines between its ranges. */
export function labelEntries(labels: readonly SavedLabel[]): PrWalkthroughGuideUnitV1[] {
  return labels.flatMap((label) =>
    label.changedRanges.map(({ startLine, endLine }) => ({
      filePath: label.filePath,
      symbol: label.name,
      startLine,
      endLine,
      tier: label.tier,
      confidence: label.probability,
      risk: label.risk,
      reason: `Decisions API: ${label.tier} (${label.probability.toFixed(2)}), risk ${label.risk.toFixed(1)}/4`,
    }))
  );
}
