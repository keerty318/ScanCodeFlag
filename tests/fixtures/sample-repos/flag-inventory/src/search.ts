import { ldClient } from "./launchdarkly";

export async function search(user: User, q: string) {
  if (await ldClient.variation("beta.search", user, false)) {
    return betaSearch(q);
  }
  return classicSearch(q);
}
