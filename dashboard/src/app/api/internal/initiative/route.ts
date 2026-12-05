import { createScheduledHandoff } from "@/lib/runtime-v2/scheduled-handoff.ts";
import { runInitiativeTick } from "@/lib/initiative/tick.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The dashboard holds the leases needed to wake a cold assistant and use its tools.
// The scheduler can only ask for the normal, owner-scoped pass.
export const POST = createScheduledHandoff("initiative", async () => ({
  passes: (await runInitiativeTick()).length,
}));
