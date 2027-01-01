# ScanCodeFlag

### AI-Assisted Code Intelligence and Technical Debt Management Platform

ScanCodeFlag is a full-stack software maintenance platform
designed to identify stale feature flags, unused code and
potential technical debt across software repositories.

It combines deterministic static analysis, AI-assisted
recommendations and GitHub-integrated cleanup workflows
to support safer and more efficient code maintenance.

## Problem Statement

As software applications evolve, outdated feature flags,
unused functions, redundant imports and inactive code
accumulate, increasing technical debt, maintenance
complexity and development costs.

Manually identifying and safely removing such code can be
time-consuming and error-prone.

ScanCodeFlag addresses this challenge through automated
detection, evidence-based analysis and controlled cleanup.

## Key Features

- GitHub repository integration
- Multi-language feature flag detection
- Stale feature flag identification
- Unused and potentially unreachable code analysis
- Feature flag usage analytics
- Risk and confidence assessment
- AI-assisted explanations and recommendations
- Repository-level scan summaries
- Code cleanup suggestions and diff previews
- Human-approved pull request generation
- Controlled merge and rejection workflows
- Interactive analytics dashboard
- CSV report generation
- Organization and team management
- Role-based access control
- Audit logging

## Supported Languages

Feature flag detection supports:

- JavaScript
- TypeScript
- Python
- Java
- Go

Additional analysis supports HTML, CSS and configuration
files, with analysis depth varying by file type.

## Feature Flag Integrations

- LaunchDarkly
- Unleash
- Firebase Remote Config
- ConfigCat
- Split
- Environment variables
- Custom feature flag patterns

## System Workflow

1. Connect an authorized GitHub repository.
2. Select a repository branch and initiate a scan.
3. Detect feature flags and analyse source code.
4. Evaluate usage, risk and confidence.
5. Generate AI-assisted explanations.
6. Review findings and proposed cleanup changes.
7. Approve or reject cleanup proposals.
8. Generate a GitHub pull request after approval.
9. Review validation and CI results before merging.
10. Track findings, outcomes and audit history.

## AI Integration

ScanCodeFlag supports OpenAI-compatible AI providers,
including Google Gemini.

AI is used for:

- Explaining detected findings
- Summarizing repository analysis
- Providing advisory cleanup recommendations
- Highlighting risks and uncertainties

Deterministic analysis remains the primary source of
truth. Scanning continues even when the AI provider
is unavailable.

## Safety and Security

- Explicit human approval before repository changes
- No direct pushing of cleanup changes to the base branch
- Role-based permissions
- Firebase security rules
- Credential redaction
- Organization-level data isolation
- Pull request validation and merge safeguards
- Audit trails for important actions

## Technology Stack

| Category | Technologies |
|---|---|
| Frontend | Next.js, React, TypeScript |
| UI | Tailwind CSS, shadcn/ui, Radix UI |
| Backend | Node.js, Next.js, Firebase Cloud Functions |
| Database | Cloud Firestore |
| Authentication | Firebase Authentication |
| AI Integration | OpenAI-compatible API, Google Gemini |
| Version Control Integration | GitHub API, GitHub Apps |
| Validation | Zod |
| Testing | Vitest, Playwright |

## Project Structure

```text
ScanCodeFlag/
├── app/             # Application routes and APIs
├── components/      # Reusable UI components
├── domain/          # Core analysis and business logic
├── lib/             # Infrastructure and integrations
├── functions/       # Firebase Cloud Functions
├── firebase/        # Security rules and indexes
├── hooks/           # React hooks
├── repositories/    # Data access
├── services/        # Application services
├── scripts/         # Development utilities
├── tests/           # Automated tests
├── docs/            # Technical documentation
└── package.json
```

## Installation

### Prerequisites

- Node.js 22 or later
- npm
- Firebase project
- GitHub App configuration
- AI provider API key (optional)

### Setup

Install dependencies:

```bash
npm ci
npm --prefix functions ci
```

Create a `.env.local` file using `.env.example`
as the configuration template.

Configure Firebase and GitHub integration using
the setup guides in the `docs/` directory.

Start the development server:

```bash
npm run dev
```

Open:

http://localhost:3000

## Testing

```bash
npm test
npm run typecheck
npm run lint
npm run build
```

The project includes unit, integration, security
and end-to-end test suites.

## Limitations

Static analysis cannot guarantee that every apparently
unused code element is safe to remove. Dynamic references,
external integrations and framework conventions may
require manual review.

AI recommendations are advisory, and repository changes
require explicit approval.

## Project Category

Hackathon Team Project

## Objective

To improve software maintainability, reduce technical debt
and enable responsible, AI-assisted code maintenance
through transparent analysis and human-controlled automation.