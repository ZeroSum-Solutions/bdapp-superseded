import { clsx, type ClassValue } from "clsx";
import { relativeTime as relativeTimeAt } from "@zs/client";
import { twMerge } from "tailwind-merge";

export { currencyDigits, formatMinor, formatMoney, formatNumber, formatPhone, initials, weekChange } from "@zs/client";

export const cn = (...inputs: ClassValue[]) => twMerge(clsx(inputs));
export const relativeTime = (iso: string, now = Date.now(), zone = Intl.DateTimeFormat().resolvedOptions().timeZone): string =>
  relativeTimeAt(iso, now, zone);
/** Keeps focus ring unclipped inside horizontal scrollers. */
export const revealOnFocus = (e: { currentTarget: HTMLElement }) => e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
