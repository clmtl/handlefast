import { env } from "../_generated/server";
import { PROCESS_VERSION } from "./savProcess";

// This opt-in never authorizes other flows (including proactive delivery notices).
export function requiresSavApproval() {
  return (
    env.REQUIRE_EMAIL_APPROVAL === "true" &&
    env.SAV_GMAIL_PROCESS_VERSION !== String(PROCESS_VERSION)
  );
}
