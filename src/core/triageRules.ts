import type { DiffHunk } from './diff';
import { rangesOfLines } from './rangeMath';
import type { LineRange, PrFileClassification, TriageRange, TriageTier } from './types';

export const AI_SKIP_CONFIDENCE_FLOOR = 0.9;

const TIER_PRIORITY: Record<TriageTier, number> = {
  must: 0,
  review: 1,
  skip: 2,
};

const SKIP_FILE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|go\.sum|Gemfile\.lock|poetry\.lock)$/i,
  /\.snap$/i,
  /\.min\.(?:js|css|mjs|cjs)$/i,
  /\.(?:generated|gen|pb)\.[^/]+$/i,
  /\.g\.dart$/i,
  /(?:^|\/)(?:dist|build|coverage)\//i,
];

const MUST_FILE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.github\/workflows\//i,
  /(?:^|\/)package\.json$/i,
  /(?:^|\/)(?:firestore|storage)\.rules$/i,
  /(?:^|\/)(?:auth|security|migrations)\//i,
  /(?:^|\/)[^/]*(?:auth|token|secret|password|credential|permission)[^/]*\.[^/]+$/i,
  /(?:^|\/)Dockerfile(?:\.[^/]+)?$/i,
];

const DELETED_ASSERTION = /\b(?:expect|assert|assertEquals|assertStrictEqual|assertThrows)\s*\(/;
const SKIPPED_TEST = /\b(?:test|it|describe)\.(?:skip|todo|only)\s*\(/;
const IMPORT_LINE =
  /^(?:import\b|export\s+(?:type\s+)?(?:\*|\{)|from\s+['"]|const\s+\w+\s*=\s*require\(|}\s*from\s+['"]|[\w\s,*{}]+,?\s*$)/;
const COMMENT_LINE = /^(?:\/\/|\/\*|\*\/?$|#|--)/;
const TYPE_DECL_START = /^(?:export\s+)?(?:interface|type)\s+[A-Za-z_]\w*/;

export function tierRank(tier: TriageTier): number {
  return TIER_PRIORITY[tier];
}

export function higherPriorityTier(first: TriageTier, second: TriageTier): TriageTier {
  return tierRank(first) <= tierRank(second) ? first : second;
}

export function mergeTierWithGuardrail(
  ruleTier: TriageTier | undefined,
  aiTier: TriageTier | undefined,
  aiConfidence?: number
): TriageTier {
  if (ruleTier === 'must') return 'must';
  if (!aiTier) return ruleTier ?? 'review';
  if (aiTier === 'skip' && ruleTier !== 'skip' && (aiConfidence ?? 0) < AI_SKIP_CONFIDENCE_FLOOR) {
    return 'review';
  }
  return aiTier;
}

export function isTestFilePath(filePath: string): boolean {
  return (
    /(?:^|\/)(?:tests?|__tests__|specs?)\//i.test(filePath) ||
    /\.(?:test|spec)\.[^/]+$/i.test(filePath) ||
    /_test\.(?:go|dart)$/.test(filePath) ||
    /Test\.php$/.test(filePath)
  );
}

export const SENSITIVE_FILE_REASON = 'Deterministic guardrail: sensitive auth, workflow, or dependency file';

function fileLevelRule(
  filePath: string,
  classification: PrFileClassification
): { tier: TriageTier; reason: string } | undefined {
  if (classification === 'renamed' || classification === 'binary') {
    return { tier: 'skip', reason: `Deterministic rule: ${classification} file with no diff lines` };
  }
  if (SKIP_FILE_PATTERNS.some((pattern) => pattern.test(filePath))) {
    return { tier: 'skip', reason: 'Deterministic rule: lockfile, snapshot, or generated asset' };
  }
  if (MUST_FILE_PATTERNS.some((pattern) => pattern.test(filePath))) {
    return { tier: 'must', reason: SENSITIVE_FILE_REASON };
  }
  return undefined;
}

function hunkChangedRange(hunk: DiffHunk): LineRange | undefined {
  let rightLine = hunk.newStart;
  let firstChanged: number | undefined;
  let lastChanged: number | undefined;
  for (const line of hunk.body) {
    if (line.startsWith('+')) {
      if (rightLine > 0) {
        firstChanged ??= rightLine;
        lastChanged = rightLine;
      }
      rightLine++;
    } else if (line.startsWith(' ')) {
      rightLine++;
    }
  }
  return firstChanged !== undefined && lastChanged !== undefined
    ? { startLine: firstChanged, endLine: lastChanged }
    : undefined;
}

function isCommentOrBlank(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === '' || COMMENT_LINE.test(trimmed);
}

function isPureImportHunk(added: readonly string[], removed: readonly string[]): boolean {
  const all = [...added, ...removed].map((line) => line.trim()).filter(Boolean);
  if (all.length === 0) return false;
  const hasImportKeyword = all.some((line) => /^(?:import\b|export\s+(?:type\s+)?(?:\*|\{))/.test(line));
  return hasImportKeyword && all.every((line) => IMPORT_LINE.test(line));
}

function isPureAdditiveTypeHunk(filePath: string, added: readonly string[], removed: readonly string[]): boolean {
  if (!/\.tsx?$/i.test(filePath) || removed.length > 0 || added.length === 0) return false;
  const nonEmpty = added.map((line) => line.trim()).filter(Boolean);
  if (nonEmpty.length === 0 || !TYPE_DECL_START.test(nonEmpty[0]!)) return false;
  // Reject runtime statements inside the hunk so functions/values never classify as type-only.
  return nonEmpty.every(
    (line) => !/\b(?:function|class|const|let|var|return|throw|await|if|for|while)\b/.test(line)
  );
}

function classifySingleHunk(filePath: string, hunk: DiffHunk): { tier: TriageTier; reason: string } | undefined {
  const added: string[] = [];
  const removed: string[] = [];
  for (const line of hunk.body) {
    if (line.startsWith('+') && !line.startsWith('+++')) added.push(line.slice(1));
    else if (line.startsWith('-') && !line.startsWith('---')) removed.push(line.slice(1));
  }
  if (added.length === 0 && removed.length === 0) return undefined;

  if (isTestFilePath(filePath)) {
    if (removed.some((line) => DELETED_ASSERTION.test(line))) {
      return { tier: 'must', reason: 'Deterministic guardrail: removes test assertion' };
    }
    if (added.some((line) => SKIPPED_TEST.test(line))) {
      return { tier: 'must', reason: 'Deterministic guardrail: skips or focuses test' };
    }
  }

  const normalizedAdded = added.map((line) => line.trim()).filter(Boolean);
  const normalizedRemoved = removed.map((line) => line.trim()).filter(Boolean);
  if (normalizedAdded.join('\n') === normalizedRemoved.join('\n')) {
    return { tier: 'skip', reason: 'Deterministic rule: whitespace or indentation-only change' };
  }
  if (added.every(isCommentOrBlank) && removed.every(isCommentOrBlank)) {
    return { tier: 'skip', reason: 'Deterministic rule: comment or blank-line change only' };
  }
  if (isPureImportHunk(added, removed)) {
    return { tier: 'skip', reason: 'Deterministic rule: import-only change' };
  }
  if (isPureAdditiveTypeHunk(filePath, added, removed)) {
    return { tier: 'skip', reason: 'Deterministic rule: additive TypeScript type/interface definition' };
  }
  return undefined;
}

export function classifyFileRuleTriage(
  filePath: string,
  classification: PrFileClassification,
  hunks: readonly DiffHunk[],
  changedLines: ReadonlySet<number>
): TriageRange[] {
  const fileRule = fileLevelRule(filePath, classification);
  if (fileRule) {
    const ranges = changedLines.size > 0 ? rangesOfLines(changedLines) : [{ startLine: 1, endLine: 1 }];
    return ranges.map((range) => ({
      ...range,
      tier: fileRule.tier,
      reason: fileRule.reason,
      source: 'rule',
    }));
  }

  const results: TriageRange[] = [];
  for (const hunk of hunks) {
    const range = hunkChangedRange(hunk);
    if (!range) continue;
    const verdict = classifySingleHunk(filePath, hunk);
    if (verdict) {
      results.push({ ...range, tier: verdict.tier, reason: verdict.reason, source: 'rule' });
    }
  }
  return results;
}
