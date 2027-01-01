import type { Metadata } from "next";
import { GitHubConnectionCard } from "@/components/repositories/github-connection-card";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getServerEnv } from "@/lib/env/server";
import { githubConnectionState } from "@/lib/integrations/github/connection-state";
import { webhookSecret } from "@/lib/integrations/github/config";
import { requireWorkspace } from "@/lib/server/workspace";

export const metadata: Metadata = { title: "Integrations" };

/**
 * GitHub connection and its server-side settings. Only whether a setting is
 * configured is shown (by variable name), never a value. Connecting and
 * disconnecting are admin-only (the card and the services both check).
 */
export default async function IntegrationsSettingsPage() {
  const { active } = await requireWorkspace();
  const connection = await githubConnectionState(active.organization.id);
  const env = getServerEnv();
  const webhooks = webhookSecret(env) !== null;
  const webhookUrl = env.APP_URL
    ? `${env.APP_URL.replace(/\/+$/, "")}/api/integrations/github/webhook`
    : null;

  return (
    <div className="max-w-3xl space-y-6">
      <GitHubConnectionCard state={connection} />
      <Card>
        <CardHeader>
          <CardTitle>GitHub webhooks and links</CardTitle>
          <CardDescription>
            Server settings, configured in the hosting environment (see docs/github-setup.md).
          </CardDescription>
        </CardHeader>
        <CardContent>
          <dl className="space-y-4 text-sm">
            <div>
              <dt className="flex items-center gap-2 font-medium">
                Webhooks{" "}
                <Badge variant={webhooks ? "secondary" : "outline"}>
                  {webhooks ? "Configured" : "Not configured"}
                </Badge>
              </dt>
              <dd className="text-muted-foreground mt-1">
                {webhooks
                  ? "GitHub deliveries are accepted only with a valid signature (HMAC SHA-256 of the body)."
                  : "GITHUB_WEBHOOK_SECRET isn't set (or is shorter than 20 characters), so every delivery is refused. Pull request status still updates when a page loads and on manual refresh."}
                {webhookUrl && (
                  <span className="mt-1 block break-all">
                    Webhook URL for the GitHub App: {webhookUrl}
                  </span>
                )}
              </dd>
            </div>
            <div>
              <dt className="flex items-center gap-2 font-medium">
                App URL{" "}
                <Badge variant={env.APP_URL ? "secondary" : "outline"}>
                  {env.APP_URL ? "Configured" : "Not configured"}
                </Badge>
              </dt>
              <dd className="text-muted-foreground mt-1">
                {env.APP_URL
                  ? "Pull request descriptions link back to findings and scan reports."
                  : "APP_URL isn't set: pull request descriptions are created without links back to ScanCodeFlag."}
              </dd>
            </div>
          </dl>
        </CardContent>
      </Card>
    </div>
  );
}
