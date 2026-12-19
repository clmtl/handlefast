import { v } from "convex/values";
import { internalAction } from "./_generated/server";

// Operator-only smoke test. No session, credentials, user-provided URLs or redirects.
const app = "https://app.handlefast.io";
const checks = [
  ["https://handlefast.io/sign-in?from=check", 307, "redirect"],
  [`${app}/`, 200, "home"],
  [`${app}/sign-in`, 200, "login"],
  [`${app}/api/auth/get-session`, 200, "anonymous"],
  ["https://handlefast.shopifast.io/sign-in", 200, "login"],
  ["https://handlefast.shopifast.io/api/auth/get-session", 200, "anonymous"],
  ["https://handlefast.bk201li.workers.dev/sign-in", 200, "login"],
] as const;

export const production = internalAction({
  args: {},
  returns: v.array(v.object({ url: v.string(), status: v.number(), ok: v.boolean() })),
  handler: async () =>
    Promise.all(
      checks.map(async ([url, expected, kind]) => {
        try {
          const response = await fetch(url, { redirect: "manual" });
          const status = response.status;
          if (status !== expected) return { url, status, ok: false };
          if (kind === "redirect") {
            return {
              url,
              status,
              ok: response.headers.get("location") === `${app}/sign-in?from=check`,
            };
          }
          const body = await response.text();
          const ok =
            kind === "anonymous"
              ? body.trim() === "null"
              : body.includes(kind === "login" ? 'type="password"' : "HandleFast");
          return { url, status, ok };
        } catch {
          return { url, status: 0, ok: false };
        }
      }),
    ),
});
