# Flag health analysis

A deterministic engine (`domain/analysis/`) that turns observed signals into an explainable
verdict for each flag. It is pure: no I/O, no randomness, no AI, and `now` is injected. The same
inputs always produce the same output, and results are deep-frozen.

```
FeatureFlag + detections + usage aggregates + repository activity
        │  buildFlagSignals()
        ▼
   FlagSignals ──► six component scores ──► weighted staleness score
        │                                     │
        └──► facts ──► ordered classification rules ──► risk level ──► safety gates
                                                                          │
                     HealthResult (frozen) ──► healthToFindingDraft() ──► findings
                          │
                          └──► applyAiEnrichment(): adds aiSummary + advisories only
```

## Signals

| Signal | Source |
| --- | --- |
| Flag age | `flag.firstSeenAt` |
| Last source-code reference, reference count, branch coverage | latest scan detections (`code.references`, branches) |
| Fallback behaviour | literal default in the SDK call (`boolVariation("k", ctx, false)` → false) |
| Last usage, evaluation count, environment count, production usage | usage-import aggregates per environment |
| Permanently enabled/disabled | share of production evaluations serving one value |
| Repository activity, recent commits | repository last commit, commits in 90 days, archived |
| Issue/PR references | open issues and PRs mentioning the flag, where the provider exposes them |
| Flag type, owner | flag classification (release, experiment, kill_switch, …), owner |

A missing signal is **not guessed**. The component is marked unavailable, its weight is
redistributed across the available components, and confidence drops.

## Staleness score

```
stalenessScore = age × 0.25 + inactivity × 0.30 + permanentState × 0.15
               + lowUsage × 0.15 + codeComplexity × 0.10 + repositoryActivity × 0.05
```

The result is rounded to an integer from 0 to 100. Weights are configurable per organization
(`settings/analysis`) and normalized to sum to 1.

| Component | 0 | 100 |
| --- | --- | --- |
| age | just created | ≥ `maxAgeDays` (365), linear |
| inactivity | evaluated today | ≥ 2 × `staleAfterDays` (`staleAfterDays` scores 50); no evaluation in the window scores 100 |
| permanentState | 50/50 split | ≥ `permanentStateRatio` (99%) one value; needs ≥ `minEvaluations` (100) |
| lowUsage | ≥ `highUsagePerDay` (1000/day) | 0 evaluations, log-scaled |
| codeComplexity | no references | 8/reference + 6/extra file + 6/negated reference, capped |
| repositoryActivity | commit ≤ 30 days ago | ≥ 365 days or archived; no commits in 90 days → at least 60 |

Each result includes a `breakdown` per component: `score`, `weight`, `contribution` (points
added) and a plain-language `detail`.

**Confidence** = 0.2 + 0.8 × (share of weight with available data), then × 0.85 if usage is sparse
(some, but fewer than `minEvaluations`) and × 0.8 with no code scan. Zero evaluations over a full
window is evidence, not sparse data.

## Classification (first matching rule wins)

1. **Unknown:** no code scan and no usage data, or confidence < `minConfidence` (0.5).
2. **Unused:** a scan ran and found no code references.
3. **Active:** every reference is on non-default branches (still in development).
4. **High Risk:**
   - a long-running experiment: mixed production values, older than `abandonedAfterDays`,
     still evaluated recently; or
   - a stale-ish flag (score ≥ `possiblyStaleScore`, or a permanent value) that is a kill switch,
     permission or operational flag, or spans ≥ 10 references or ≥ 5 files.
5. **Abandoned:** score ≥ `abandonedScore` (75) **and** inactive for ≥ `abandonedAfterDays` (90),
   or that old when no usage data exists.
6. **Possibly Stale:** score ≥ `possiblyStaleScore` (50), **or** permanently ON/OFF in production
   (fully rolled out or dead), regardless of score.
7. **Active:** everything else.

Thresholds are inclusive: a score of exactly 50 is Possibly Stale, and 49 is Active. Scores are
rounded before comparison, so the thresholds match the number people see.

## Risk level

Points from:
- kill switch (+3), or other protected type (+2)
- fallback mismatch (+2), or unknown fallback with a permanent value (+1)
- high complexity (+1), negated references (+1)
- mixed production values (+1)
- heavy production use (+1)
- open issues or PRs (+1)
- evaluated in production but not found in scanned code (+1)

Totals map as: 0 → low, 1–2 → medium, 3–4 → high, 5+ → critical.

## Safety gates

`automaticCleanupSafe` is **true only if every gate passes**:

| Gate | Blocks when |
| --- | --- |
| `NOT_REMOVABLE_CLASSIFICATION` | not Abandoned or Unused |
| `RISK_NOT_LOW` | risk above low |
| `LOW_CONFIDENCE` | confidence < `autoCleanupMinConfidence` (0.8) |
| `PROTECTED_FLAG_TYPE` | kill switch, permission or operational flag |
| `TOO_MANY_REFERENCES` | more than `autoCleanupMaxReferences` (5) references |
| `NEGATED_USAGE` | any negated reference |
| `OPEN_REFERENCES` | open issues or PRs mention the flag |
| `RECENT_ACTIVITY` | evaluated within `staleAfterDays`; for Unused, any production evaluations |
| `STATE_NOT_PERMANENT` | Abandoned, but there's neither a proven permanent value nor "never evaluated" |
| `FALLBACK_NOT_SAFE` | Abandoned, but the code fallback doesn't match the permanent value, or (never evaluated) isn't known |

`requiresManualReview` = not Active **and** not safe. The two are never both true.

`recommendedAction`:

| Classification | Action |
| --- | --- |
| Active | keep |
| Possibly Stale | review_and_remove |
| Abandoned | remove_flag_and_dead_code |
| Unused | remove_from_provider |
| High Risk | investigate_risk |
| Unknown | collect_more_data |

## Reason codes

Every result lists stable `reasonCodes` (see `domain/analysis/reasons.ts`), for example
`NEVER_EVALUATED`, `PERMANENTLY_ENABLED`, `FALLBACK_MISMATCH`, `KILL_SWITCH`,
`ONLY_ON_FEATURE_BRANCHES` and `SCORE_ABOVE_ABANDONED`. `explanation` is assembled
deterministically from them: the verdict, score, confidence and risk, then the reasons, then the
cleanup decision with the blocking gates.

## AI boundary

`applyAiEnrichment(result, ai)` copies the frozen deterministic result and adds only:
- `aiSummary`: plain text, sanitized, at most 2000 characters;
- `aiAdvisories`: notes where the AI disagreed (classification, action, or "safe to remove").

Classification, score, confidence, risk, reason codes, recommended action, `automaticCleanupSafe`
and `requiresManualReview` **cannot** be changed by AI. The result object is frozen and the
function never reads AI values into those fields. Stored findings keep AI text in `aiSummary`
only, and Security Rules don't let clients edit health fields.

## Persistence

`healthToFindingDraft()` produces a finding for every non-Active, non-Unknown flag:

| Health | Finding type |
| --- | --- |
| Unused | `unused_flag` |
| permanently ON | `fully_rolled_out` |
| permanently OFF | `dead_branch` |
| otherwise | `stale_flag` |

The finding classification is `safe_to_remove` or `review_required`. The finding stores
`healthClassification`, `score`, `confidence`, `reasonCodes`, `explanation`, `recommendedAction`,
`risk`, `evidence`, `automaticCleanupSafe`, `requiresManualReview` and a `scoreBreakdown`.
