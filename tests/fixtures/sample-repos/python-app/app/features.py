import os
import ldclient
from UnleashClient import UnleashClient

FEATURE_NEW_REPORTS = True
MAX_RETRIES = 5

client = UnleashClient(url="https://unleash.example.com/api", app_name="reports")


class ReportService:
    """Generates reports. Calls is_feature_enabled("docstring-flag") are documentation only."""

    def generate(self, user):
        if is_feature_enabled("reports.pdf-v2"):
            return self._pdf_v2(user)
        elif client.is_enabled("reports.csv-streaming"):
            return self._csv(user)
        else:
            return self._legacy(user)

    def summary(self, user):
        show = ldclient.get().variation("reports-summary-card", user, False)
        return show

    def _pdf_v2(self, user):
        return feature_flags["reports.pdf-v2"]


def beta_enabled():
    # is_feature_enabled("commented-flag")
    return os.environ.get("FF_REPORTS_BETA") == "1" and not is_feature_enabled("reports.kill-switch")


def config():
    return {"enable_scheduled_reports": True, "timeout": 30}
