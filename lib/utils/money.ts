/** Amounts are stored in haléře (hundredths of CZK). */
export function toHalere(amountInCzk: number): number {
  return Math.round(amountInCzk * 100);
}

export function formatCzk(amountInHalere: number): string {
  return `${(amountInHalere / 100).toFixed(2)} CZK`;
}
