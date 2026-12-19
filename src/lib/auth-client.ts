import { convexClient } from "@convex-dev/better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

export const authClient = createAuthClient({
  baseURL: typeof window === "undefined" ? import.meta.env.VITE_SITE_URL : window.location.origin,
  plugins: [convexClient()],
});
