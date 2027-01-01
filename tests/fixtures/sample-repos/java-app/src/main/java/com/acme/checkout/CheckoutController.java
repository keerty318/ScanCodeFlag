package com.acme.checkout;

import com.launchdarkly.sdk.LDContext;
import com.launchdarkly.sdk.server.LDClient;
import io.getunleash.Unleash;

public class CheckoutController {
    public static final boolean ENABLE_FAST_LANE = false;
    private final LDClient ldClient;
    private final Unleash unleash;

    public CheckoutController(LDClient ldClient, Unleash unleash) {
        this.ldClient = ldClient;
        this.unleash = unleash;
    }

    public String checkout(LDContext context) {
        boolean oneClick = ldClient.boolVariation("one-click-checkout", context, false);
        if (oneClick) {
            return "one-click";
        }
        if (unleash.isEnabled("checkout.address-autocomplete")) {
            return "autocomplete";
        } else {
            return "manual";
        }
    }

    public boolean paypal() {
        String env = System.getenv("FEATURE_PAYPAL");
        String home = System.getenv("JAVA_HOME");
        return "true".equals(env) && FeatureFlags.isFeatureEnabled("checkout.paypal");
    }
}
