# Dashboard, flags and findings

These pages show the deterministic analysis results and let people triage them:

| Route | Shows |
|---|---|
| `/dashboard` | Headline metrics, the classification trend and distribution, the latest scan, recent pull requests, and the findings that need attention. |
| `/flags` | Every flag with its latest health, with filters, sorting and pagination. |
| `/flags/[flagId]` | One flag's health, where it appears in code and usage, and its findings. |
| `/findings` | Findings, with filters, sorting and pagination. |
| `/findings/[findingId]` | One finding's full evidence, the triage actions, the evidence timeline and comments. |

Viewers can read all of these pages. Triage requires `findings.manage`, and cleanup decisions require `cleanup.approve`; both permissions belong to maintainers and admins.

## Where the data comes from

The pipeline's last stage, `generating_findings`, writes three things:

- **Findings.** Besides the deterministic classification, score, risk, explanation and reason codes, each finding stores:
  - `sourceReferences`: up to 50 unique locations, each with its code line, language and detection method
  - `referenceCount`, `languages`, `detectionMethods` and `environments`
  - `usageSummary`: the window, evaluation counts and per-environment usage. It is `null` when no usage data has been imported.
  - `evidenceItems`, `safetyBlockers`, `permanentState`, `lastDetectedAt`, and `aiSummary` (advisory only)
- **Flags.** `healthClassification`, `score`, `risk`, `confidence`, `languages`, `detectionMethods`, `evaluationCount`, `lastScanId` and `lastAnalyzedAt`. When several repositories reference the same flag, the most recently analysed repository's values win.
- **Scans.** A `summary` with counts by classification and by risk, plus the number of cleanup opportunities. The trend chart is built from these summaries.

## Metrics

All metrics are computed in `domain/dashboard/metrics.ts`.

| Metric | Definition |
|---|---|
| Total flags | Flags that are not `removed` or `archived`. |
| Active / Possibly stale / Abandoned | Flags by `healthClassification`. |
| High risk | Flags classified High Risk, or flags rated `high` or `critical` risk. |
| Cleanup opportunities | Actionable findings whose effective classification is Possibly Stale, Abandoned or Unused. Actionable means open, reviewed, approved, or snoozed past the snooze date. |
| Trend | One point per day for the last 30 days. Each point sums, per repository and branch, the latest completed scan at the end of that day. |

A repository or branch filter at the top of the dashboard narrows every metric.

## Filters and sorting

Filters live in the URL, so a filtered view can be shared and the back button works. `parseListFilters` in `domain/dashboard/filters.ts` validates each parameter with Zod. Invalid values fall back to "no filter" instead of producing an error.

| Parameter | Values |
|---|---|
| `repository`, `branch`, `environment`, `language`, `method` | Exact match. The dropdowns offer only values that appear in the data. |
| `classification` | A health classification (the effective one for findings). |
| `risk` | `low`, `medium`, `high` or `critical`. |
| `scoreMin`, `scoreMax` | 0–100, inclusive. |
| `lastUsage` | `7d`, `30d` or `90d` (used within that window); `not_30d` or `not_90d` (not used for that long, including flags with no data); `never` (no usage recorded). |
| `status` (findings only) | `actionable` (the default), `all`, or a specific status. |
| `q` | Substring of the flag key. |
| `sort` | `risk` (the default; ties broken by score), `score`, `last_usage` (never-used flags first, then the oldest), `references`, `recent_scan`. |
| `page` | Pages hold 25 rows. |

The lists read up to 2,000 flags or findings per organization, highest score first, and then filter, sort and paginate in memory. This supports any combination of filters without a composite index for each combination. Past the cap, a notice appears.

## Triage workflow

```
open ⇄ reviewed → ignored (reason) → open
  │        │   → snoozed (until date) → open | reviewed | ignored | approved | rejected
  │        └──→ approved ⇄ rejected (reason) → open
  └──────────→ resolved → open
```

The full transition map is `FINDING_TRANSITIONS` in [domain/models/finding.ts](../domain/models/finding.ts).

| Action | Permission | Confirmation | Notes |
|---|---|---|---|
| Mark reviewed | `findings.manage` | none (not destructive) | Repeating it changes nothing. |
| Snooze | `findings.manage` | dialog with a date (7, 30 or 90 days, or a custom date) | Up to 365 days. An expired snooze reopens on the next scan. |
| Ignore | `findings.manage` | dialog with a required reason | Stays ignored across re-scans. |
| Change classification | `findings.manage` | dialog with a required reason | Stored as `classificationOverride`. The deterministic value stays in `healthClassification`, and re-scans never clear an override. Choosing the analysis result again removes the override. |
| Approve cleanup | `cleanup.approve` | alert dialog listing the potential impact | Allowed only when the effective classification is Possibly Stale, Abandoned or Unused. Approval records a decision only: it changes no code and opens no pull request. |
| Reject cleanup | `cleanup.approve` | dialog with a required reason | |
| Reopen | `findings.manage` | alert dialog | Clears the snooze and any cleanup decision. |
| Comment | any member | none | |

Every action goes through a Server Action, then `FindingService`. The service checks the caller's role against Firestore, validates the input and the transition, and writes the change together with an audit entry in one transaction. The audit actions are:

- `finding.reviewed`, `finding.ignored`, `finding.snoozed`, `finding.reopened`
- `finding.classification_changed`
- `cleanup.approved`, `cleanup.rejected`
- `comment.added`

Findings are server-write-only in Firestore Security Rules, so no client can skip validation or the audit log.

Re-scans refresh the analysis fields and keep the triage state. Two exceptions: a resolved finding that is detected again reopens (a regression), and so does an expired snooze.

## Finding detail page

- **Facts:** score, confidence, classification (including the analysis result when a person changed it), risk, repository, branch, last detected, last usage, evaluation count, environments, reference count and detection methods.
- **Recommended action and potential impact.** The impact lines come from `potentialImpact()` and cover:
  - how many references and files a cleanup touches
  - which code path is kept
  - negated references
  - missing usage data and live production usage
  - every environment the flag is evaluated in
  - high risk, and any safety checks that block automatic cleanup
- **Deterministic explanation:** the explanation text, the reason codes and the score breakdown (value, weight and points for each signal).
- **AI explanation:** the stored advisory `aiAnalysis` (see [ai.md](ai.md)): the AI opinion and whether it agrees, confidence, potential risks, advisories, model, provider and time. If AI failed or wasn't run, it shows why and says that deterministic analysis is used.
- **Source references:** each line is syntax-highlighted on the server with Shiki (light and dark themes, HTML-escaped). No highlighter code ships to the browser. The first 20 references are highlighted and the rest are listed.
- **Usage by environment, evidence items, an evidence timeline** (first seen, last evaluated per environment, opened, last detected, triage, classification change, cleanup decision) **and comments**.

## Limitations

- Lists and metrics cover at most 2,000 flags and 2,000 findings per organization, by score.
- A flag's health reflects whichever repository was analysed most recently.
- Trend history begins with the first scan run after this phase. Older scans have no `summary`.
- Resolving a finding and creating a pull request belong to the cleanup and PR phases.
