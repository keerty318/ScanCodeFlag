import { formatPrice } from "@/lib/money";
import { greet } from "./lib/greet";
import { unusedHelper } from "./lib/helpers";
import type { Price } from "./types";

export async function main(): Promise<void> {
  const price: Price = { amount: 5 };
  console.log(greet("Ada"), formatPrice(price.amount));
  const { loadReports } = await import("./lazy/reports");
  loadReports();
}

main();
