import { apiRoute } from "@/lib/api";
import { configStatus } from "@/lib/env";

export const dynamic = "force-dynamic";

/**
 * Liveness + configuration readiness. Reports which integrations are
 * configured by NAME only — never values.
 */
export const GET = apiRoute(async () => {
  const status = configStatus();
  return {
    status: "ok",
    platformReady: status.platformReady,
    aiReady: status.aiReady,
    checks: status.checks.map(({ id, ready, required }) => ({ id, ready, required })),
  };
});
