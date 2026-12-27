import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { COLORS, RADIUS, SHADOW, SPACE, TYPE } from "../src/ui/theme";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const design = read("../../../design/DESIGN.md").split("\n---")[0]!, css = read("../../dashboard/src/styles/theme.css");
/** The `name: value` lines under one top-level heading of the front matter. */
function section(name: string): Record<string, string> {
  const body = new RegExp(`^${name}:\\n((?: {2}.*\\n?)+)`, "m").exec(design)?.[1];
  if (!body) throw new Error(`DESIGN.md has no ${name}`);
  return Object.fromEntries([...body.matchAll(/^ {2}"?([\w-]+)"?: "?([^"\n]+)"?$/gm)].map((m) => [m[1]!, m[2]!]));
}
const block = (selector: string) => {
  const start = css.indexOf(`${selector} {`), body = css.slice(start, css.indexOf("\n}", start));
  const vars = Object.fromEntries([...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
  const value = (name: string): string | undefined => { const v = vars[name], ref = /^var\(--([\w-]+)\)$/.exec(v ?? ""); return ref ? value(ref[1]!) : v; };
  return value;
};

it("OA-10: light has every colour of DESIGN.md", () => {
  const colors = section("colors");
  expect(Object.keys(colors).length).toBeGreaterThan(20);
  expect(COLORS.light).toMatchObject(colors);
});
it.each([["light", ":root"], ["dark", ':root[data-theme="dark"]']] as const)("OA-10: %s has the dashboard's values", (scheme, selector) => {
  const value = block(selector);
  expect(COLORS[scheme]).toEqual(Object.fromEntries(Object.keys(COLORS[scheme]).map((name) => [name, value(name)])));
  expect(SHADOW[scheme]).toEqual({ card: value("elev-card"), raised: value("elev-raised") });
});
it("OA-10: type, corners and spacing are those of DESIGN.md", () => {
  const px = (all: Record<string, string>) => Object.fromEntries(Object.entries(all).map(([k, v]) => [k, Number.parseFloat(v)]));
  expect(RADIUS).toEqual(px(section("rounded")));
  expect(SPACE).toEqual(px(section("spacing")));
  const typography = /^typography:\n((?: {2}.*\n)+)/m.exec(design)![1]!;
  const styles = [...typography.matchAll(/^ {2}([\w-]+):\n((?: {4}.*\n)+)/gm)].map(([, name, body]) => {
    const get = (key: string) => new RegExp(`${key}: "?([^"\\n]+)`).exec(body!)?.[1];
    const size = Number.parseFloat(get("fontSize")!), line = get("lineHeight")!, tracking = Number.parseFloat(get("letterSpacing") ?? "0");
    return [name, { size, weight: Number(get("fontWeight")), line: line.endsWith("px") ? Number.parseFloat(line) : size * Number(line), tracking: size * tracking }] as const;
  });
  expect(styles.map(([name]) => name)).toEqual(Object.keys(TYPE));
  for (const [name, want] of styles) {
    const got = TYPE[name as keyof typeof TYPE];
    expect([got.size, got.weight]).toEqual([want.size, want.weight]);
    expect(got.line).toBeCloseTo(want.line, 0); expect(got.tracking).toBeCloseTo(want.tracking, 2);
  }
});
