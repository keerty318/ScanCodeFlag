import type { Metadata } from "next";
import { DetectionRulesForm } from "@/components/settings/detection-rules-form";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { GENERIC_FLAG_FUNCTIONS } from "@/domain/detection/detectors/generic";
import { getDomainServices } from "@/lib/server/services";
import { requireWorkspace, toActor } from "@/lib/server/workspace";

export const metadata: Metadata = { title: "Detection rules" };

export default async function DetectionRulesPage() {
  const { user, active } = await requireWorkspace();
  const scanning = await getDomainServices().settings.get(
    toActor(user),
    active.organization.id,
    "scanning",
  );

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_20rem]">
      <Card>
        <CardHeader>
          <CardTitle>Detection rules</CardTitle>
          <CardDescription>
            How scans find feature flags in {active.organization.name}&apos;s repositories. Changes
            apply to the next scan.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <DetectionRulesForm
            key={active.organization.id}
            initial={{
              sdkFunctionNames: scanning.sdkFunctionNames,
              includeGlobs: scanning.includeGlobs,
              excludeGlobs: scanning.excludeGlobs,
            }}
          />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Built in</CardTitle>
          <CardDescription>
            Always detected: LaunchDarkly, Unleash, Firebase Remote Config, ConfigCat, Split,
            feature-flag environment variables, flag objects such as{" "}
            <code>featureFlags[&quot;key&quot;]</code>, and these generic helpers.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ul className="text-muted-foreground space-y-1 font-mono text-xs">
            {GENERIC_FLAG_FUNCTIONS.map((name) => (
              <li key={name}>{name}</li>
            ))}
          </ul>
        </CardContent>
      </Card>
    </div>
  );
}
