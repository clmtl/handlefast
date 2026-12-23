import agent from "@convex-dev/agent/convex.config";
import betterAuth from "@convex-dev/better-auth/convex.config";
import { defineApp } from "convex/server";
import { v } from "convex/values";

const app = defineApp({
  env: {
    AUTH_EMAIL_FROM: v.optional(v.string()),
    BETTER_AUTH_SECRET: v.string(),
    CLOUDFLARE_EMAIL_WEBHOOK_SECRET: v.optional(v.string()),
    EMAIL_ROUTE_NAMESPACE: v.optional(v.string()),
    FLOW_DRAFT_ACCESS: v.optional(v.string()),
    FLOWPALLET_SAV: v.optional(v.string()),
    GMAIL_OAUTH_CLIENT_SECRET: v.optional(v.string()),
    GMAIL_OAUTH_CLIENT_ID: v.optional(v.string()),
    GMAIL_INBOUND_SYNC_SHOP_ID: v.optional(v.string()),
    GMAIL_INBOUND_SYNC_SHOP_IDS: v.optional(v.string()),
    GMAIL_SHOP_MAILBOXES: v.optional(v.string()),
    INBOUND_EMAIL_DOMAIN: v.optional(v.string()),
    INBOUND_SES_FORWARDING_DOMAIN: v.optional(v.string()),
    INBOUND_SES_SHOP_IDS: v.optional(v.string()),
    INBOUND_SES_WEBHOOK_SECRET: v.optional(v.string()),
    SAV_GMAIL_PROCESS_VERSION: v.optional(v.string()),
    SAV_RETURN_FR: v.optional(v.string()),
    SAV_RETURN_ES: v.optional(v.string()),
    SAV_RETURN_CHINA: v.optional(v.string()),
    REQUIRE_EMAIL_APPROVAL: v.optional(v.string()),
    RESEND_AUTH_API_KEY: v.optional(v.string()),
    SES_REGION: v.optional(v.string()),
    SES_AUTH_CREDENTIALS: v.optional(v.string()),
    SES_SHOP_CREDENTIALS: v.optional(v.string()),
    SES_SHOP_DOMAINS: v.optional(v.string()),
    VERIFIED_SHOP_SENDERS: v.optional(v.string()),
    SITE_URL: v.string(),
    LOCAL_TEST_ORIGINS: v.optional(v.string()),
    OPENAI_API_KEY: v.optional(v.string()),
    COMMERCE_ENCRYPTION_KEY: v.optional(v.string()),
    TRACK17_API_KEY: v.optional(v.string()),
    STOREFRONT_TRACKING_PILOT: v.optional(v.string()),
  },
});

app.use(betterAuth);
app.use(agent);

export default app;
