# GitHub integration

The app connects to GitHub as a **GitHub App**. Each organization installs the App on the
GitHub account or org that owns its repositories, then chooses which repositories to analyse.

## Security model

| Concern | How it's handled |
| --- | --- |
| Tokens in the browser | Never. Every GitHub call runs on the server (`lib/integrations/github`, all `server-only`). |
| Long-lived secrets | Only the App private key and client secret, in server env / Secret Manager. |
| Access tokens | Installation tokens (1 h) are minted on demand from an App JWT, **cached in memory only**, refreshed 5 min before expiry and after any `401`. Never persisted or logged. |
| What's stored | `organizations/{id}/integrations/github`: installation id, the installation's account login/type, repository selection, status, and `authorizedBy`, the GitHub user (id and login) who authorized, as verified with `GET /user`. No credentials. |
| Multiple users | The App credentials belong to ScanCodeFlag. Each ScanCodeFlag organization links its own installation, verified for the GitHub user doing it, so different customers see only their own installation's repositories. A user with several GitHub accounts creates one ScanCodeFlag organization per installation (one installation per organization today). |
| Repository identity | Scans, PR creation and metadata refresh re-resolve the repository through the installation and require the same GitHub repository id (`externalId`) that was connected. A deleted-and-recreated name is refused. |
| Revoked access | Listing or importing repositories first checks the installation with GitHub. An uninstall or suspension marks the integration `removed` / `suspended` (audited), and scans and PRs then stop with a clear message. Reconnecting restores it. |
| Installation hijacking | The install callback requires (1) a signed-in user, (2) an HMAC-signed, 10-minute `state` bound to that user and organization, (3) a GitHub OAuth `code` proving the user can access the installation (`/user/installations`), (4) the admin role, and (5) that the installation isn't already claimed by another organization (`githubInstallations/{id}`, server-only). |
| Repository access | Connecting a repository fetches it with the installation token, so only repositories the customer granted can be connected. |
| Rate limits | Primary limit → a clear error with the reset time (no hour-long waits). Secondary limits (`Retry-After` ≤ 60 s) and `5xx` errors are retried with backoff, at most 2 times. |
| Pull requests | Opened only by `PullRequestService.create` after explicit human approval of an approved patch (see [pull-requests.md](pull-requests.md)); nothing calls it automatically. |

## 1. Create the GitHub App

GitHub → Settings → Developer settings → **GitHub Apps** → *New GitHub App*. For an organization,
use Organization settings → Developer settings instead.

| Setting | Value |
| --- | --- |
| GitHub App name | e.g. `Acme Feature Flag Manager` (its slug becomes `GITHUB_APP_SLUG`) |
| Homepage URL | your app URL |
| Callback URL | `https://<your-domain>/api/integrations/github/callback` (used by both the install flow and "Connect your GitHub account"; it must match exactly, or GitHub answers `redirect_uri_mismatch`) |
| **Request user authorization (OAuth) during installation** | ✅ **Required** (provides the `code` used to verify the installer) |
| Setup URL | leave empty (with the option above, GitHub uses the Callback URL) |
| Redirect on update | ✅ (so "Manage repository access" returns to the app) |
| Webhook | **Active**. URL `https://<your-domain>/api/integrations/github/webhook`, a random secret of at least 20 characters (e.g. `openssl rand -hex 32`; also set as `GITHUB_WEBHOOK_SECRET`), and SSL verification on |
| Subscribe to events | **Pull request**, **Check suite**, **Check run** (installation events are always sent) |
| Where can this App be installed? | "Any account" for a SaaS deployment, "Only on this account" for internal use |

**Repository permissions** (least privilege):

| Permission | Access | Why |
| --- | --- | --- |
| Metadata | Read-only | mandatory; repository list and metadata |
| Contents | Read and write | read files to scan; write is used only for approved cleanup branches and commits |
| Pull requests | Read and write | open approved cleanup PRs; read their status; close declined ones |
| Checks | Read-only | read CI check runs on cleanup pull requests (merge policy) and receive check webhooks |
| Commit statuses | Read-only | read legacy commit statuses (CI systems that report statuses instead of check runs) |

**Merging from ScanCodeFlag** ("Merge into main") uses **Contents: write** and **Pull requests:
write**. Before any branch, commit or merge, ScanCodeFlag reads the installation's permissions and
stops with a clear message if write access is missing. GitHub enforces branch protection, required
reviews, required status checks and signed-commit rules on every merge, including ones made by the
App; ScanCodeFlag never asks to bypass them, and it uses only the merge methods enabled in the
repository's settings (Settings → General → Pull Requests).

**Account permissions:** none needed. ScanCodeFlag identifies the GitHub user with `GET /user` (id and login) and never reads or compares email addresses, so accounts without a public email work. (An "Email addresses" permission added earlier is unused and can be removed.)

**User authorization tokens:** keep **Expire user authorization tokens** enabled (GitHub's default). ScanCodeFlag holds a user token for at most 15 minutes and revokes it when the import ends.

No organization permissions are needed. If you only want read-only analysis for now,
set Contents and Pull requests to **Read-only**. Branch, commit and PR operations will then fail
with a clear permission error.

For local development, add a second callback URL:
`http://localhost:3000/api/integrations/github/callback`.

## 2. Collect credentials

| Variable | Where |
| --- | --- |
| `GITHUB_APP_ID` | App settings → General → *App ID* |
| `GITHUB_APP_SLUG` | the last part of `https://github.com/apps/<slug>` |
| `GITHUB_APP_CLIENT_ID` | App settings → General → *Client ID* |
| `GITHUB_APP_CLIENT_SECRET` | App settings → General → *Generate a new client secret* |
| `GITHUB_APP_PRIVATE_KEY` | App settings → General → *Private keys* → *Generate a private key* (downloads a `.pem`) |
| `GITHUB_STATE_SECRET` | generate: `openssl rand -base64 48` |
| `GITHUB_API_URL`, `GITHUB_WEB_URL` | only for GitHub Enterprise Server |
| `GITHUB_WEBHOOK_SECRET` | the webhook secret from step 1 (at least 20 characters). Optional: without it every delivery is refused with 503 and pull request status updates only on page load or manual refresh |
| `APP_URL` | this app's public URL. Optional: without it pull requests are created without links back to findings |

The private key can be pasted as PEM with literal `\n` sequences, or base64-encoded:

```bash
base64 -w0 your-app.private-key.pem                                       # bash
[Convert]::ToBase64String([IO.File]::ReadAllBytes("your-app.private-key.pem"))  # PowerShell
```

Check what is set with `npm run check:env` (variable names only, never values). Put them in `.env.local` for development, or in your host's encrypted environment / Firebase
Secret Manager in production. **Never** prefix them with `NEXT_PUBLIC_`.

## 3. Connect from the app

Any signed-in ScanCodeFlag user connects **their own** GitHub account: nothing is tied to a particular GitHub account, username or email. Each user normally works in their own organization (created at sign-up), which links one GitHub App installation, on their own account or on a GitHub organization they manage. Members invited to an organization connect their own GitHub accounts through that organization's installation. From **Repositories**:

1. **Connect GitHub** (or **Add repositories** once connected) opens **Connect your GitHub account**, which explains the steps. Choose **Continue with GitHub**: no username, email or password is asked.
2. **GitHub authenticates you** (GitHub App user authorization) and asks you to authorize the App.
   - `/api/integrations/github/authorize` signs a 10-minute state bound to your ScanCodeFlag user (uid from the server-side session) and organization.
   - The state's random nonce is also set in an httpOnly cookie, sent only to `/api/integrations/github/*`. The callback accepts the state only with that cookie and then deletes it, so it works **once**, in **this browser**: no CSRF, no replayed or leaked callback URL, and no linking someone else's GitHub code to your account.
   - ScanCodeFlag never asks for your GitHub password.
3. **The callback verifies:**
   - you're signed in, and the state is valid, unexpired, yours, and matches the cookie;
   - the one-time code (exchanged on the server);
   - who you are on GitHub (`GET /user`);
   - which installation:
     - **Organization already linked:** your account must be able to access that installation (`/user/installations`; the installation comes from Firestore, never from the URL).
     - **None linked yet (admins):** the installations your account can access, from GitHub's `/user/installations`.
       - Exactly one is linked.
       - With several (your account plus organizations), you **choose** on the Repositories page from that list. The list is sealed in an encrypted 15-minute cookie with your token, and the choice is checked with GitHub again.
       - With none, you're sent to install the App (with a new one-time state); GitHub returns to the callback after installing.
     - **Install flow:** the `installation_id` in the URL must be one your account can access (GitHub decides), and an installation can be linked to only one ScanCodeFlag organization.

   If any check fails, nothing is linked and the token is revoked.
4. **Link.** The GitHub identity GitHub reported is linked to **your** ScanCodeFlag user: `organizations/{org}/githubConnections/{uid}` stores the GitHub user id, login, installation and verification time. No token is stored. A GitHub account can be linked by one member of an organization at a time.
5. **Choose repositories.** The list shows only repositories your account **and** the installation can access, from GitHub's `/user/installations/{id}/repositories`. Private repositories are included and marked; already-connected and archived ones can't be selected; long lists page.
6. **Import selected repositories.** For each one, the server checks, whatever the browser sent:
   - your token can read it;
   - the App installation can read it;
   - both report the same GitHub repository id;
   - it isn't archived.

   Then it stores the repository's metadata, default branch and languages in Firestore (`organizations/{org}/repositories`). Already-connected repositories are reported, not duplicated, and failures are listed per repository. No code is changed and no pull request is opened.
7. **Cancel**, or finishing the import, revokes the GitHub user token and deletes the session.

**Manage repository access** returns to GitHub to change the installation's repository selection. **Disconnect GitHub** unlinks the installation and marks repositories disconnected; history is kept. To revoke access entirely, also uninstall the App in GitHub.

**Where the user token lives:** an AES-256-GCM-encrypted, httpOnly, SameSite=Lax cookie (`Secure` on HTTPS) for at most 15 minutes. It is bound to your ScanCodeFlag user, the organization and the installation, and its key is derived from `GITHUB_STATE_SECRET`. It is **never** stored in Firestore or readable by browser code; the integration record stores only who authorized (GitHub user id and login).

**Who can do this:**
- **Installing the GitHub App** (Connect GitHub when nothing is installed, Manage repository access, Disconnect GitHub): admins (`integrations.manage`).
- **Connecting your own GitHub account and importing:** maintainers and admins (`repositories.import`). Viewers see the repositories but can't import.
- **Every list and import checks on the server:**
  - your role;
  - that the organization's installation is live and is the one you authorized against;
  - that **your own** connection record exists and is the GitHub account in your session.

  A session copied from another person, or a GitHub account linked by someone else, is refused.

**Per-member disconnect and revocation:**
- **Disconnect my GitHub account** revokes your token and marks your connection disconnected; repositories, scans and other members are unchanged.
- If GitHub reports your authorization revoked (for example, you revoked the App in GitHub's settings), your connection is marked `revoked` and your session is ended.
- **Disconnect GitHub** (admin, whole organization) also ends every member's connection.

**Limitation:** one App installation per organization. A member's GitHub account can import only the repositories it can access *within that installation*. Repositories that live in another GitHub account need the App installed there, linked to its own FlagGuard organization.

Each repository page has a **Scan repository** button (default or tracked branch).

**Real data only.** Every repository and scan comes from your installation; there is no demo or
sample data. Unused-code cleanups open pull requests from a branch created at the analysed commit
(`scancodeflag/cleanup-<scan>-<id>`). A maintainer merges them on the pull request page in
ScanCodeFlag ("Merge into main", after explicit confirmation) or on GitHub
([code-cleanup.md](code-cleanup.md)).

If a GitHub organization requires owner approval, the callback reports "Installation requested".
Connect again after an owner approves it.

## 4. Roles

| Action | Role |
| --- | --- |
| View repositories, metadata, languages, branches | Viewer+ |
| Refresh metadata from GitHub | Maintainer+ |
| Connect/disconnect GitHub, add/disconnect repositories | Admin |
| Choose tracked branches (repository page → Branches; each must exist on GitHub) | Admin |
| Scan the default or a tracked branch | Maintainer+ |

## 5. Manual check with two test accounts

The automated tests use a simulated GitHub API. To verify against real GitHub, use two throwaway GitHub accounts, A and B. Each needs one **private** test repository; never use a production repository.

1. Configure the App (sections 1–2) with the local callback URL and run `npm run dev:emulators`. Firebase data stays in the emulators; GitHub calls are real.
2. In two browser profiles, register two ScanCodeFlag users. Each creates their own organization.
3. User 1 → Repositories → **Connect GitHub** → sign in to GitHub as A → install on A → select A's test repository. Expect **Connected**, "authorized by @A", and only A's repositories under **Add repository**.
4. User 2 does the same with B. Expect only B's repositories.
5. Isolation:
   - User 2's list never shows A's repository.
   - Finishing User 1's install link while signed in as User 2 fails with "wrong user".
   - Installing A's installation in User 2's organization fails with "already linked".
6. Import, choose a tracked branch, scan. Expect findings in the right organization (emulator UI: `organizations/{orgId}/…`).
7. Revocation: uninstall the App from A on GitHub, then open **Add repository** in User 1's organization. Expect **Disconnected** with a reconnect button, and scans to stop.

## Provider abstraction

`domain/integrations/repository-provider.ts` defines `RepositoryProvider`. It covers
installations, repository listing and metadata, branches, languages, file listing and reading,
branch creation, single-commit changes, PR creation and PR status.
`GitHubRepositoryProvider` implements it, and `lib/integrations/registry.ts` resolves providers by id.
GitLab and Bitbucket plug in through the same interface; their connection shapes are already in
the `ProviderConnection` union, and the registry reports them as not yet available.

## Troubleshooting

Each failed connection shows a category (configuration, authorization, installation, repository access, temporary) and a **Retry** button. The server log has one line per failure, `GitHub callback failed {"flow","step","error","reason","status","shown"}`, with no codes, tokens or GitHub messages. `step` is `verify_user` (OAuth code exchange and `/user/installations`), `link_installation` (the App's own `GET /app/installations/{id}`, then Firestore), `load_integration` or `authorize_user`.

**Check the App's credentials without changing anything:** `npm run check:env -- --probe-github`. It signs an App JWT with `GITHUB_APP_PRIVATE_KEY` and calls `GET /app` and `GET /app/installations`, both read-only. It reports whether GitHub accepts the key for `GITHUB_APP_ID`, and whether `GITHUB_APP_SLUG` and `GITHUB_APP_CLIENT_ID` belong to that App.

**Callback URL:** it must match exactly (scheme, host, port, path). `http://localhost:3000/api/integrations/github/callback` works only while the app runs locally on port 3000 and that URL is in the App's Callback URL list.

| Message | Fix |
| --- | --- |
| "GitHub rejected this server's GitHub App credentials (HTTP 401)" | The private key in `GITHUB_APP_PRIVATE_KEY` isn't one GitHub currently accepts for the App: typically it was rotated and the old key deleted, or `GITHUB_APP_ID` is another App's. In App settings → General → Private keys, generate a key, put it in `GITHUB_APP_PRIVATE_KEY`, restart, and run `npm run check:env -- --probe-github`. |
| "GitHub says this App can't see that installation (HTTP 404)" | The App was uninstalled, or `GITHUB_APP_ID` points at another App. Install again (Connect GitHub). |
| "GitHub didn't accept the sign-in code" | The code expired or was used twice (retry), or `GITHUB_APP_CLIENT_ID` / `GITHUB_APP_CLIENT_SECRET` don't belong to the App. |
| "GitHub couldn't be reached or is limiting requests" | Temporary; retry. |
| The Connect GitHub dialog asks for a GitHub username or email, or "Send verification code" spins | That is the removed email-code dialog from an old page or an old server. Restart `npm run dev` (or redeploy) and reload the page. The current dialog asks for nothing and opens GitHub. |
| `UnrecognizedActionError: Server Action "…" was not found on the server`, or "ScanCodeFlag was updated since this page was opened" | The browser page was built before the server was rebuilt or redeployed, so it calls Server Actions that no longer exist. Reload the page (a hard reload if needed). If a fresh page still shows it, stop the dev server, delete `.next`, and start it again. |
| "The GitHub connection link expired or was tampered with" | The state is older than 10 minutes, was already used, or was opened in another browser than the one that clicked Connect GitHub (the one-time cookie is missing). Start again from **Connect GitHub** in the same browser. |
| "started by a different user" | You signed in to ScanCodeFlag as someone else between starting and finishing. Start again. |
| "GitHub App isn't configured" | Admins see which variables are **missing** or **invalid** (names only, never values) on the Repositories page. Fix them and restart. An invalid value no longer breaks other pages. |
| "That isn't a valid GitHub username…" / "No GitHub user or organization has that name." | Fix the optional account hint, or leave it empty. |
| "didn't return an authorization code" | Enable *Request user authorization (OAuth) during installation*. |
| "can't access that installation" | Sign in to GitHub as a user with access to the account where the App is installed. |
| "already linked to another organization" | Disconnect it from the other organization first. |
| "The GitHub App was uninstalled on GitHub" | Connect GitHub again (this creates a new installation). |
| "now points to a different GitHub repository" | The repository was deleted and re-created, or replaced by another one with the same name. Disconnect it and add it again. |
| "rate limit was reached" | Wait until the time shown; installation limits are per installation (5,000+ requests/hour). |
| "doesn't have permission" | Grant the repository permissions listed above, then accept the updated permissions in GitHub. |
