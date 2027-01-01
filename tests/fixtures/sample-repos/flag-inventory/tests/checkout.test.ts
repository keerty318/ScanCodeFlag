import { isFeatureEnabled } from "../src/flags";

it("uses the new checkout when enabled", () => {
  expect(isFeatureEnabled("new_checkout")).toBe(true);
});
