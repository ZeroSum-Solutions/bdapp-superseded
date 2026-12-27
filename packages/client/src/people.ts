/** How a person and a moment are shown in a list. */
import { zonedDateKey } from "./time.js";

export function relativeTime(iso: string, now: number, zone: string): string {
  const minutes = Math.round((now - Date.parse(iso)) / 60000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  const [today, day] = [zonedDateKey(now, zone), zonedDateKey(iso, zone)];
  if (day === today) return `${Math.round(minutes / 60)} h ago`;
  const days = Math.round((Date.parse(today) - Date.parse(day)) / 86_400_000);
  return days <= 1 ? "Yesterday" : `${days} days ago`;
}
export function initials(name: string | null | undefined): string {
  if (!name) return "?";
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? parts.at(-1)?.[0] ?? "" : "")).toUpperCase();
}
export function formatPhone(phone: string | null): string | null {
  const m = phone ? /^\+1(\d{3})(\d{3})(\d{4})$/.exec(phone) : null;
  return m ? `+1 ${m[1]} ${m[2]} ${m[3]}` : phone;
}

const HUES = ["#6f93ff", "#a58bff", "#ff7ab6", "#ffb547", "#4fd1ff", "#ff8a65", "#e07cff", "#7cc4ff"] as const;
export function avatarHue(name: string): string {
  // FNV-1a spreads similar names more evenly than a plain multiply.
  let hash = 0x811c9dc5;
  for (const ch of name) hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  return HUES[hash % HUES.length] ?? HUES[0];
}
