export function formatPrice(n: number): string {
  return `$${round(n)}`;
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

function legacyFormat(n: number): string {
  return String(n);
}

export const CURRENCY = "USD";
