/**
 * Fixed error codes passed back from the install callback via the query
 * string. Only these codes are ever rendered (no reflected text).
 */
export const GITHUB_CALLBACK_ERRORS = {
  not_configured: "The GitHub App isn't configured on this server. See the setup guide.",
  invalid_state: "The GitHub connection link expired or was tampered with. Start again.",
  wrong_user: "The GitHub connection was started by a different user. Start again from your account.",
  missing_code:
    "GitHub didn't return an authorization code. Enable \"Request user authorization (OAuth) during installation\" in the App settings.",
  not_authorized: "Your GitHub account can't access that installation.",
  already_linked: "That GitHub installation is already linked to another organization.",
  suspended: "That GitHub installation is suspended. Unsuspend it in GitHub first.",
  forbidden: "Your role in this organization can't do this: connecting your GitHub account and importing repositories needs the maintainer role, and installing the GitHub App needs an admin.",
  failed: "Connecting GitHub failed for an unexpected reason. Nothing was changed. Retry; if it keeps failing, the server log line \"GitHub callback failed\" says which step failed.",
  invalid_account: "That isn't a valid GitHub username or organization name.",
  account_not_found: "No GitHub user or organization has that name.",
  authorization_denied: "GitHub authorization was cancelled. Nothing was connected.",
  installation_not_accessible:
    "Your GitHub account can't access the GitHub App installation linked to this organization. Ask an owner of that GitHub account or organization to add you, or connect with an account that has access.",
  not_connected: "GitHub isn't connected for this organization yet. An admin can connect it.",
  app_credentials_rejected:
    "GitHub rejected this server's GitHub App credentials (HTTP 401). The private key in GITHUB_APP_PRIVATE_KEY was probably rotated or deleted on GitHub, or GITHUB_APP_ID belongs to another App. An admin must fix the server configuration (check with npm run check:env -- --probe-github), restart the server, then retry.",
  installation_unknown:
    "GitHub says this App can't see that installation (HTTP 404). The App may have been uninstalled, or GITHUB_APP_ID points at a different App. Install the App again from here, then retry.",
  app_permission_missing:
    "The GitHub App doesn't have the permissions it needs on that installation. Accept the App's requested permissions on GitHub (Settings → Applications → Installed GitHub Apps), then retry.",
  oauth_exchange_failed:
    "GitHub didn't accept the sign-in code: it expired or was already used, or GITHUB_APP_CLIENT_ID / GITHUB_APP_CLIENT_SECRET don't belong to this App. Retry; if it keeps failing, check those settings.",
  github_unavailable: "GitHub couldn't be reached or is limiting requests right now. Nothing was changed. Retry in a minute.",
  github_account_in_use:
    "That GitHub account is already connected by another member of this organization. Each member connects their own GitHub account; sign in to GitHub with yours and retry.",
} as const;

export type GitHubCallbackError = keyof typeof GITHUB_CALLBACK_ERRORS;

export function isGitHubCallbackError(value: unknown): value is GitHubCallbackError {
  return typeof value === "string" && value in GITHUB_CALLBACK_ERRORS;
}

/** What kind of problem it is, so the page can say what to do. */
export type GitHubCallbackErrorCategory = "configuration" | "authorization" | "installation" | "repository_access" | "temporary" | "unknown";

export const GITHUB_CALLBACK_ERROR_CATEGORIES: Record<GitHubCallbackError, GitHubCallbackErrorCategory> = {
  not_configured: "configuration",
  app_credentials_rejected: "configuration",
  missing_code: "configuration",
  invalid_state: "authorization",
  wrong_user: "authorization",
  not_authorized: "authorization",
  authorization_denied: "authorization",
  oauth_exchange_failed: "authorization",
  forbidden: "authorization",
  invalid_account: "authorization",
  account_not_found: "authorization",
  already_linked: "installation",
  suspended: "installation",
  installation_unknown: "installation",
  not_connected: "installation",
  installation_not_accessible: "repository_access",
  github_account_in_use: "authorization",
  app_permission_missing: "repository_access",
  github_unavailable: "temporary",
  failed: "unknown",
};

export const GITHUB_CALLBACK_CATEGORY_LABELS: Record<GitHubCallbackErrorCategory, string> = {
  configuration: "Server configuration problem",
  authorization: "GitHub authorization problem",
  installation: "GitHub App installation problem",
  repository_access: "Repository access problem",
  temporary: "Temporary GitHub problem",
  unknown: "Unexpected problem",
};
