import { cronRoutes } from "./delivery/cron.js";
import { vercelCronEntry } from "./cron-startup.js";
import { parseErasureEnv } from "./erasure/config.js";
import { startErasure } from "./erasure/start.js";

export default vercelCronEntry({
  job: "erasure", cronPath: "/cron/erasure", databaseUrlVariable: "ERASURE_SERVICE_DATABASE_URL",
  parseEnv: parseErasureEnv, start: startErasure,
  poolOf: (s) => s.servicePool, errorLabel: "Deletion run failed",
  routes: (input) => cronRoutes({ path: "/cron/erasure", killSwitch: "ERASURE_WORKER", name: "Deletion", ...input }),
});
