import { renderCheckout } from "./checkout";

test("new checkout", () => {
  mockFlag(isFeatureEnabled("new-checkout"));
  renderCheckout({});
});
