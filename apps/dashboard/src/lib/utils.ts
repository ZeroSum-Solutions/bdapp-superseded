import { clsx, type ClassValue } from "clsx";
import { relativeTime as relativeTimeAt } from "@zs/client";
import { twMerge } from "tailwind-merge";

export { formatPhone, initials } from "@zs/client";

export const cn = (...inputs: ClassValue[]) => twMerge(clsx(inputs));
export const formatMoney = (amount: number, currency = "USD", fractionDigits = 0) =>
  new Intl.NumberFormat("en-US", {
    style: "currency", currency, maximumFractionDigits: fractionDigits, minimumFractionDigits: fractionDigits,
  }).format(amount);
export const formatNumber = (value: number) => new Intl.NumberFormat("en-US").format(value);
export const weekChange = (thisWeek: number, lastWeek: number) =>
  lastWeek === 0 ? null : Math.round(((thisWeek - lastWeek) / lastWeek) * 100);
export const relativeTime = (iso: string, now = Date.now(), zone = Intl.DateTimeFormat().resolvedOptions().timeZone): string =>
  relativeTimeAt(iso, now, zone);
/** Keeps focus ring unclipped inside horizontal scrollers. */
export const revealOnFocus = (e: { currentTarget: HTMLElement }) => e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
export function currencyDigits(currency: string): number {
  try { return new Intl.NumberFormat("en-US", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2; }
  catch { return 2; }
}
export function formatMinor(amountMinor: number, currency: string): string {
  const digits = currencyDigits(currency), scale = 10 ** digits, shown = amountMinor % scale === 0 ? 0 : digits;
  try { return formatMoney(amountMinor / scale, currency, shown); } catch { return `${(amountMinor / scale).toFixed(shown)} ${currency}`; }
}
