/** The values of design/DESIGN.md (light) and apps/dashboard/src/styles/theme.css (dark). test/theme.test.ts compares them (OA-10). */
const light = {
  bg: "#ffffff", surface: "#ffffff", tray: "#eeeef1", "tray-deep": "#e6e6ea", inset: "#f6f6f8",
  fg: "#141418", "fg-2": "#33333b", muted: "#55555f", meta: "#62626c",
  border: "#e3e3e8", "border-soft": "#ececf0", "border-strong": "#8e8e97",
  primary: "#3047f0", "primary-on": "#ffffff", "primary-active": "#1f2fbc", ink: "#141418", "ink-on": "#ffffff",
  accent: "#3047f0", "accent-on": "#ffffff", "accent-tint": "#ebeeff", "accent-ink": "#2236c9",
  nav: "#17171c", "nav-fg": "#c9c9d2", "nav-fg-strong": "#ffffff", "nav-lit": "#5065ff",
  info: "#0a5875", "info-tint": "#e3f2f9", success: "#2236c9", "success-tint": "#e8ecff",
  warn: "#6f4800", "warn-tint": "#fff2d4", danger: "#a83020", "danger-tint": "#fdebe8", skeleton: "#e6e6ea",
};
export type ColorName = keyof typeof light;
export type Colors = Readonly<Record<ColorName, string>>;
const dark: Colors = {
  bg: "#0e0e11", surface: "#1d1d23", tray: "#16161b", "tray-deep": "#101013", inset: "#26262d",
  fg: "#f4f4f6", "fg-2": "#d6d6de", muted: "#b0b0ba", meta: "#a2a2ad",
  border: "#2d2d35", "border-soft": "#25252c", "border-strong": "#787883",
  primary: "#4d62ff", "primary-on": "#ffffff", "primary-active": "#3f53e6", ink: "#f4f4f6", "ink-on": "#141418",
  accent: "#95a2ff", "accent-on": "#0e0e11", "accent-tint": "#242a52", "accent-ink": "#b9c1ff",
  nav: "#2a2a33", "nav-fg": "#d0d0d9", "nav-fg-strong": "#ffffff", "nav-lit": "#95a2ff",
  info: "#7fd0f2", "info-tint": "#13303d", success: "#a3aeff", "success-tint": "#242a52",
  warn: "#f5c873", "warn-tint": "#3a2c10", danger: "#ff9a8c", "danger-tint": "#3f1b16", skeleton: "#34343e",
};
export type Scheme = "light" | "dark";
export const COLORS: Readonly<Record<Scheme, Colors>> = { light, dark };

/** Drawn with `boxShadow`, as the dashboard's --elev-card and --elev-raised are. */
export const SHADOW: Readonly<Record<Scheme, { card: string; raised: string }>> = {
  light: {
    card: "0 0 0 1px rgba(20, 20, 24, 0.05), 0 1px 2px rgba(20, 20, 24, 0.05), 0 6px 16px -8px rgba(20, 20, 24, 0.1)",
    raised: "0 14px 34px -10px rgba(20, 20, 24, 0.45), 0 3px 8px rgba(20, 20, 24, 0.18)",
  },
  dark: {
    card: "0 0 0 1px rgba(255, 255, 255, 0.06), 0 1px 2px rgba(0, 0, 0, 0.5), 0 8px 20px -10px rgba(0, 0, 0, 0.7)",
    raised: "0 0 0 1px rgba(255, 255, 255, 0.08), 0 14px 34px -10px rgba(0, 0, 0, 0.8), 0 3px 8px rgba(0, 0, 0, 0.5)",
  },
};
/** The dashboard's springs (lib/motion.ts): things that slide, and small things that arrive. */
export const SPRING = { slide: { stiffness: 360, damping: 32, mass: 0.6 }, pop: { stiffness: 520, damping: 26, mass: 0.6 } } as const;

/** `weight` picks one of the four Manrope files: a phone does not make weights up. */
export type Weight = 400 | 600 | 700 | 800;
export interface TypeStyle { size: number; line: number; weight: Weight; tracking: number }
export const TYPE = {
  "page-title": { size: 32, line: 37, weight: 800, tracking: -0.96 },
  "kpi-value": { size: 32, line: 32, weight: 800, tracking: -0.96 },
  "card-title": { size: 18, line: 24, weight: 700, tracking: -0.27 },
  body: { size: 15, line: 22.5, weight: 400, tracking: 0 },
  field: { size: 16, line: 24, weight: 400, tracking: 0 },
  ui: { size: 14, line: 20, weight: 600, tracking: 0 },
  meta: { size: 12, line: 16, weight: 400, tracking: 0 },
} satisfies Record<string, TypeStyle>;
export type TypeName = keyof typeof TYPE;

export const RADIUS = { sm: 10, md: 14, lg: 20, tray: 28, pill: 9999 } as const;
export const SPACE = { 1: 4, 2: 8, 3: 12, 4: 16, 5: 20, 6: 24, 8: 32, 10: 40, 12: 48 } as const;
export const TOUCH = 44;
