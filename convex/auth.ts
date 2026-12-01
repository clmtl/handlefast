import type { GenericCtx } from "@convex-dev/better-auth";
import { createClient } from "@convex-dev/better-auth";
import { convex } from "@convex-dev/better-auth/plugins";
import { betterAuth } from "better-auth/minimal";
import { components } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import { env } from "./_generated/server";
import authConfig from "./auth.config";
import { localTestOrigins } from "./lib/localTesting";
import { sendWithSes, sesCredentials } from "./lib/sesEmail";

export const authComponent = createClient<DataModel>(components.betterAuth);

export const createAuth = (ctx: GenericCtx<DataModel>) => {
  return betterAuth({
    baseURL: env.SITE_URL,
    trustedOrigins: localTestOrigins(env.LOCAL_TEST_ORIGINS),
    secret: env.BETTER_AUTH_SECRET,
    database: authComponent.adapter(ctx),
    emailVerification: {
      sendOnSignIn: true,
      sendOnSignUp: true,
      sendVerificationEmail,
    },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
    },
    plugins: [convex({ authConfig })],
  });
};

async function sendVerificationEmail({ user, url }: { user: { email: string }; url: string }) {
  const emailFrom = env.AUTH_EMAIL_FROM;
  if (!emailFrom || !sesCredentials("auth")) {
    if (isLocalSiteUrl(env.SITE_URL)) {
      console.info(`Email verification link for ${user.email}: ${url}`);
      return;
    }

    throw new Error("Email verification delivery is not configured.");
  }

  const result = await sendWithSes("auth", {
    from: emailFrom,
    to: [user.email],
    html: `<p>Welcome to HandleFast.</p><p><a href="${url}">Verify your email</a> to finish signing in.</p>`,
    subject: "Verify your HandleFast email",
    text: `Verify your HandleFast email: ${url}`,
  });
  if (!("id" in result)) throw new Error("Email verification delivery failed.");
}

function isLocalSiteUrl(siteUrl: string) {
  return siteUrl.startsWith("http://localhost") || siteUrl.startsWith("http://127.0.0.1");
}
