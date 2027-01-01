import { initialize } from "unleash-client";
import { SplitFactory } from "@splitsoftware/splitio";
import * as configcat from "configcat-node";
import { getBoolean, getRemoteConfig } from "firebase/remote-config";

const unleash = initialize({ url: "https://unleash.example.com/api", appName: "billing" });
const splitClient = SplitFactory({ core: { authorizationKey: "x" } }).client();
const configCatClient = configcat.getClient("sdk-key");
const remoteConfig = getRemoteConfig();

export const billingConfig = {
  enableInvoiceV2: true,
  retryCount: 3,
  debug: false,
};

export class BillingService {
  async charge(customerId: string): Promise<void> {
    if (unleash.isEnabled("billing.stripe-v2")) {
      await this.chargeWithStripeV2(customerId);
    }
    const treatment = splitClient.getTreatment(customerId, "billing_retry_policy");
    if (treatment === "on") {
      await this.retry();
    }
  }

  async invoice(): Promise<boolean> {
    const pdf = await configCatClient.getValueAsync("invoice-pdf-export", false);
    return pdf && getBoolean(remoteConfig, "invoice_dark_mode");
  }

  isDynamic(name: string): boolean {
    return unleash.isEnabled(name);
  }

  legacy(flags: Record<string, boolean>): boolean {
    return flags.legacyInvoices;
  }

  private async chargeWithStripeV2(_id: string) {}
  private async retry() {}
}

export function multi(user: string) {
  return splitClient.getTreatments(user, ["billing_retry_policy", "billing_new_tax_engine"]);
}
