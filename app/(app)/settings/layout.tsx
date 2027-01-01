import { PageHeader } from "@/components/shared/page-header";
import { SettingsNav } from "@/components/settings/settings-nav";
import { SETTINGS_NAV_ITEM } from "@/lib/navigation";

export default function SettingsLayout({ children }: LayoutProps<"/settings">) {
  return (
    <div className="space-y-6">
      <PageHeader title={SETTINGS_NAV_ITEM.title} description={SETTINGS_NAV_ITEM.description} />
      <SettingsNav />
      {children}
    </div>
  );
}
