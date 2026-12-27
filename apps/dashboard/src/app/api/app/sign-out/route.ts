import { appSignOut } from "@/lib/server/app-sign-in";
import { withHostingModeGuard } from "@/lib/server/hosting-mode";
import { liveSetupFromEnv } from "@/lib/server/live-config";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const POST = withHostingModeGuard((req: Request) => appSignOut(req, liveSetupFromEnv()));
