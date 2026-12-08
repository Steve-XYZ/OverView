import { requiredSecret, SESSION_SECRET_ENV } from "../src/hosted/auth.ts";
import { neonStore } from "../src/hosted/neonStore.ts";
import { handleDeleteAccount, json } from "../src/hosted/routes.ts";

export async function DELETE(request: Request): Promise<Response> {
  try {
    return await handleDeleteAccount(request, { store: neonStore(), sessionSecret: requiredSecret(SESSION_SECRET_ENV) });
  } catch {
    return json(500, { error: "The hosted application could not delete the account." });
  }
}
