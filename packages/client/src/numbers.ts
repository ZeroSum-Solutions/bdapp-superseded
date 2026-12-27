export const formatMoney = (amount: number, currency = "USD", fractionDigits = 0) =>
  new Intl.NumberFormat("en-US", {
    style: "currency", currency, maximumFractionDigits: fractionDigits, minimumFractionDigits: fractionDigits,
  }).format(amount);
export const formatNumber = (value: number) => new Intl.NumberFormat("en-US").format(value);
export const weekChange = (thisWeek: number, lastWeek: number) =>
  lastWeek === 0 ? null : Math.round(((thisWeek - lastWeek) / lastWeek) * 100);
export function currencyDigits(currency: string): number {
  try { return new Intl.NumberFormat("en-US", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2; }
  catch { return 2; }
}
export function formatMinor(amountMinor: number, currency: string): string {
  const digits = currencyDigits(currency), scale = 10 ** digits, shown = amountMinor % scale === 0 ? 0 : digits;
  try { return formatMoney(amountMinor / scale, currency, shown); } catch { return `${(amountMinor / scale).toFixed(shown)} ${currency}`; }
}
