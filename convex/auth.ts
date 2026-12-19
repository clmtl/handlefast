import type { GenericCtx } from "@convex-dev/better-auth";
import { createClient } from "@convex-dev/better-auth";
import { convex } from "@convex-dev/better-auth/plugins";
import { betterAuth } from "better-auth/minimal";
import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import { env, internalAction } from "./_generated/server";
import authConfig from "./auth.config";
import { productionOrigins } from "./lib/appOrigins";
import { authMailReady, sendAuthMail } from "./lib/authEmail";
import { localTestOrigins } from "./lib/localTesting";

export const authComponent = createClient<DataModel>(components.betterAuth);

export const createAuth = (ctx: GenericCtx<DataModel>) => {
  return betterAuth({
    baseURL: env.SITE_URL,
    trustedOrigins: [
      ...productionOrigins(env.SITE_URL),
      ...localTestOrigins(env.LOCAL_TEST_ORIGINS),
    ],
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
      resetPasswordTokenExpiresIn: 30 * 60,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, url }): Promise<void> => {
        if (!("scheduler" in ctx)) throw new Error("Password reset requires a scheduler.");
        await ctx.scheduler.runAfter(0, internal.auth.sendPasswordResetEmail, {
          email: user.email,
          url,
        });
      },
    },
    plugins: [convex({ authConfig })],
  });
};

export const sendPasswordResetEmail = internalAction({
  args: { email: v.string(), url: v.string() },
  returns: v.null(),
  handler: async (_ctx, { email, url }) => {
    await sendAuthMail({
      to: email,
      subject: "Réinitialise ton mot de passe HandleFast",
      text: [
        "Ouvre ce lien pour choisir un nouveau mot de passe HandleFast :",
        url,
        "Le lien expire dans 30 minutes. Si tu n’as pas demandé de réinitialisation, ignore cet e-mail.",
      ].join("\n\n"),
    });
    return null;
  },
});

async function sendVerificationEmail({ user, url }: { user: { email: string }; url: string }) {
  if (!authMailReady()) {
    if (isLocalSiteUrl(env.SITE_URL)) {
      console.info(`Email verification link for ${user.email}: ${url}`);
      return;
    }

    throw new Error("Email verification delivery is not configured.");
  }

  await sendAuthMail({
    to: user.email,
    html: `<p>Welcome to HandleFast.</p><p><a href="${url}">Verify your email</a> to finish signing in.</p>`,
    subject: "Verify your HandleFast email",
    text: `Verify your HandleFast email: ${url}`,
  });
}

function isLocalSiteUrl(siteUrl: string) {
  return siteUrl.startsWith("http://localhost") || siteUrl.startsWith("http://127.0.0.1");
}
