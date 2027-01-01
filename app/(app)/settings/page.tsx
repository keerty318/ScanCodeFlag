import type { Metadata } from "next";
import { AiSettingsForm } from "@/components/settings/ai-settings-form";
import { providerSetupText } from "@/domain/ai/setup";
import { MergePolicyForm } from "@/components/settings/merge-policy-form";
import { LeaveOrganization } from "@/components/settings/leave-organization";
import { OrganizationSettingsForm } from "@/components/settings/organization-settings-form";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ROLE_DESCRIPTIONS, ROLE_LABELS } from "@/domain/rbac/roles";
import { getDomainServices } from "@/lib/server/services";
import { requireWorkspace, toActor } from "@/lib/server/workspace";

export const metadata: Metadata = { title: "Settings" };

export default async function SettingsPage() {
  const { user, active } = await requireWorkspace();
  const role = active.membership.role;
  const services = getDomainServices();
  const ai = await services.settings.get(toActor(user), active.organization.id, "ai");
  const cleanup = await services.settings.get(toActor(user), active.organization.id, "cleanup");
  const aiSetup = (await services.codeCleanup.aiDiagnosis(active.organization.id)).provider;
  const consent = ai.codeSharingConsent;
  const consentBy = consent ? (await services.repos.members.get(active.organization.id, consent.grantedBy))?.data : null;

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_20rem]">
      <div className="space-y-6">
        <Card>
          <CardHeader>
            <CardTitle>Organization</CardTitle>
            <CardDescription>General details for {active.organization.name}.</CardDescription>
          </CardHeader>
          <CardContent>
            <OrganizationSettingsForm key={active.organization.id} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>AI explanations</CardTitle>
            <CardDescription>Off by default. AI explains findings in plain language; it never decides what is deleted.</CardDescription>
          </CardHeader>
          <CardContent>
            <AiSettingsForm
              key={active.organization.id}
              providerConfigured={aiSetup.configured}
              setupText={providerSetupText(aiSetup)}
              initial={{ enabled: ai.enabled, redactCode: ai.redactCode, maxFlagsPerScan: ai.maxFlagsPerScan, maxCodeFindingsPerScan: ai.maxCodeFindingsPerScan }}
              consent={
                consent
                  ? { grantedAt: consent.grantedAt.toISOString(), grantedBy: consent.grantedBy === user.uid ? "you" : (consentBy?.displayName ?? consentBy?.email ?? "a former member") }
                  : null
              }
            />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Merge policy</CardTitle>
            <CardDescription>What ScanCodeFlag requires before it merges a cleanup pull request. GitHub&apos;s branch protection, required reviews and checks always apply as well.</CardDescription>
          </CardHeader>
          <CardContent>
            <MergePolicyForm
              key={active.organization.id}
              initial={{ requirePassingChecks: cleanup.requirePassingChecks, allowMergeWithoutChecks: cleanup.allowMergeWithoutChecks, requiredCheckNames: cleanup.requiredCheckNames }}
            />
          </CardContent>
        </Card>
        <Card className="border-destructive/40">
          <CardHeader>
            <CardTitle>Leave organization</CardTitle>
            <CardDescription>
              Remove yourself from this organization. The last admin can&apos;t leave until another
              member is promoted.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <LeaveOrganization />
          </CardContent>
        </Card>
      </div>
      <div className="space-y-6">
        <Card>
          <CardHeader>
            <CardTitle>Your account</CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="space-y-3 text-sm">
              <div>
                <dt className="text-muted-foreground">Name</dt>
                <dd className="font-medium">{user.displayName ?? "—"}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Email</dt>
                <dd className="font-medium break-all">{user.email ?? "—"}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Sign-in method</dt>
                <dd className="font-medium">
                  {user.signInProvider === "google.com" ? "Google" : "Email and password"}
                </dd>
              </div>
            </dl>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              Your role <Badge variant="secondary">{ROLE_LABELS[role]}</Badge>
            </CardTitle>
            <CardDescription>{ROLE_DESCRIPTIONS[role]}</CardDescription>
          </CardHeader>
        </Card>
      </div>
    </div>
  );
}
