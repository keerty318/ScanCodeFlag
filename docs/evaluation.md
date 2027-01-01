# Evaluation

`/evaluation` shows how well the deterministic feature-flag analysis matches **your team's decisions on real findings**, and how long scans take. There is no sample data and no built-in answer key: real repositories don't come with one, so the only labels are the decisions people make in ScanCodeFlag.

## Labels

| Decision on a finding | Label |
| --- | --- |
| Classification changed (override) | the reviewer's class is the true class (`Reclassified`) |
| Marked reviewed, cleanup approved, or resolved, without an override | the reviewer accepted the analysis's class (`Confirmed`) |
| Cleanup rejected, without an override | the flag isn't stale; exact class unknown (`Cleanup rejected`) |
| Open, snoozed, ignored | no decision: excluded |

A finding counts as **stale** when its class is Possibly Stale, Abandoned or Unused.

## Metrics

- **Precision** = TP / (TP + FP) over reviewed findings, shown as "—" while there is nothing to divide by.
- **Known misses**: findings the analysis didn't flag as stale but a reviewer reclassified as stale. This is a lower bound, **not recall**.
- **Recall and F1 aren't shown**: stale flags nobody reviewed, or that a scan never reported, are unknown without an answer key.
- **Classification agreement**: a confusion matrix of the analysis's class against the reviewer's class (reclassified and confirmed findings; rejections only say "not stale", so they're excluded here).
- **Scan duration**: mean and median of the measured durations of the last 20 completed scans.

Legacy records of the removed demo mode are excluded.

## Code

```
domain/evaluation/evaluation.ts  verdictFor / evaluateReviews (pure), EvaluationService.evaluate (persisted data)
                                 evaluatePredictions: answer-key benchmark used only by automated tests
domain/evaluation/metrics.ts     binary metrics, confusion matrix, duration stats (null for undefined ratios)
app/(app)/evaluation/page.tsx    the page
```

## Tests

- `tests/integration/evaluation.test.ts`: labels from real service decisions (approve, reject, override, review), legacy demo findings excluded, other organizations isolated, nothing reported before any review.
- `tests/unit/evaluation-metrics.test.ts`: metric arithmetic, zero denominators, and the answer-key benchmark on a small labelled fixture.
