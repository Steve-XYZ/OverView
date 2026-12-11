import { requiredSecret, safeEqual } from "../src/hosted/auth.ts";
import { runConnected } from "../src/hosted/connections.ts";
import { database, ensureSchema } from "../src/hosted/neonStore.ts";
import { json } from "../src/hosted/routes.ts";

export const maxDuration = 300;
export async function GET(request: Request) {
  if (!process.env.CRON_SECRET || !safeEqual(request.headers.get("authorization") ?? "",
    "Bearer " + requiredSecret("CRON_SECRET"))) return json(401, {});
  const sql = database();
  await ensureSchema(sql);
  const users = await sql`SELECT user_id FROM overview_connections
    WHERE github IS NOT NULL AND linear IS NOT NULL ORDER BY last_success NULLS FIRST`;
  let failed = 0;
  async function worker() {
    while (users.length) {
      const user = users.shift()!;
      if (await runConnected(user.user_id).catch(() => "failed") === "failed") failed++;
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  return json(failed ? 500 : 200, { failed });
}
