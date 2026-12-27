// Entry point (hosted): erase one buyer's order replies from Etsy orders (connections.md C-34).
import process from "node:process";
import { hostedPool } from "../hosted.js";
import { parseHostedOrderEraseArgs, runHostedOrderErase } from "../hosted-order-erase.js";
import { consoleIo, hostedBackupChecker, runCli } from "./cli-kit.js";

let pool: ReturnType<typeof hostedPool> | undefined;
await runCli(async () => {
  const config = parseHostedOrderEraseArgs(process.argv.slice(2), process.env);
  pool = hostedPool(config.target, 2);
  await runHostedOrderErase(config, { service: pool, checkBackup: hostedBackupChecker(pool, config.target.projectRef), ...consoleIo() });
}, () => pool?.end());
