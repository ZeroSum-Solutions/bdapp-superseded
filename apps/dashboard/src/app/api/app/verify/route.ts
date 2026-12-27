import { appVerify } from "@/lib/server/app-sign-in";
import { withHostingModeGuard } from "@/lib/server/hosting-mode";
import { liveSetupFromEnv } from "@/lib/server/live-config";
import { signInLimiterFromEnv } from "@/lib/server/rate-limit";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const POST = withHostingModeGuard((req: Request) => appVerify(req, liveSetupFromEnv(), signInLimiterFromEnv()));
