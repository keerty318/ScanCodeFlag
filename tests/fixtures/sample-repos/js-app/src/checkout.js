import { ldClient } from "./ld";

// isFeatureEnabled("commented-out-flag") must not be detected
export function renderCheckout(user) {
  if (isFeatureEnabled("new-checkout")) {
    return renderNewCheckout(user);
  } else {
    return renderLegacyCheckout(user);
  }
}

export async function priceFor(user) {
  const showDiscount = await ldClient.boolVariation("discount-banner", user, false);
  return showDiscount ? applyDiscount() : basePrice();
}

const message = "isFeatureEnabled('inside-a-string') is just text";

export const ExpressCheckout = () => featureFlags["express-checkout"] && renderExpress();

if (!isFeatureEnabled("new-checkout")) {
  logLegacyUsage(message);
}

const apiBase = process.env.API_BASE_URL;
const betaSearch = process.env.FEATURE_BETA_SEARCH === "true";

/*
 * Block comment: ldClient.boolVariation("block-comment-flag", user, false)
 */
export const settings = { apiBase, betaSearch };
