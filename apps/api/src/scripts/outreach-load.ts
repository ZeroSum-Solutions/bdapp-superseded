// Entry point: `pnpm --filter @zs/api outreach:load <package.json> [--apply]` (outreach-sequencer.md OS-27).
import { readFile } from "node:fs/promises";
import process from "node:process";
import { createLoadApi, LOAD_USAGE, parseApiUrl, parseLoadArgs, runOutreachLoad } from "../outreach/load.js";
import { runCli, sysClock } from "./cli-kit.js";

const args = parseLoadArgs(process.argv.slice(2));
if (!args) { console.error(LOAD_USAGE); process.exit(2); }
const { ZS_API_URL: url, ZS_ACCESS_TOKEN: token } = process.env;
if (args.apply && (!url || !token)) { console.error("Set ZS_API_URL and ZS_ACCESS_TOKEN"); process.exit(2); }
await runCli(async () => {
  let raw: unknown;
  // A JSON error message quotes the file, which holds names and addresses.
  try { raw = JSON.parse(await readFile(args.file, "utf8")); } catch { throw new Error("The package could not be read as JSON"); }
  const ok = await runOutreachLoad(raw, sysClock.now(), args.apply ? createLoadApi(parseApiUrl(url!), token!) : null, (l) => console.log(l));
  if (!ok) process.exitCode = 1;
});
