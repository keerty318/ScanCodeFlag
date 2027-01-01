import { isFeatureEnabled } from "./flags";

export function checkout(cart: Cart) {
  if (isFeatureEnabled("new_checkout") && isFeatureEnabled("express_pay")) {
    return expressCheckout(cart);
  }
  if (isFeatureEnabled("new_checkout")) {
    return newCheckout(cart);
  }
  return legacyCheckout(cart);
}
