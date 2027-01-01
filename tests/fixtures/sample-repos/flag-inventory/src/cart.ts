import { isFeatureEnabled } from "./flags";

export const showNewCart = () => isFeatureEnabled("new_checkout");

export function byName(name: string) {
  return isFeatureEnabled(name);
}
