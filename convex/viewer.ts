import { query } from "./_generated/server";
import { getProfileByAuthUserId, requireAuthContext, requireProfile } from "./lib/authorization";

export const me = query({
  args: {},
  handler: async (ctx) => {
    const { authUser } = await requireAuthContext(ctx);
    const profile = await getProfileByAuthUserId(ctx, authUser._id);
    const hasPendingInvitation = Boolean(
      await ctx.db
        .query("teamInvitations")
        .withIndex("by_email_and_state_and_expiresAt", (q) =>
          q
            .eq("email", authUser.email.trim().toLowerCase())
            .eq("state", "pending")
            .gt("expiresAt", Date.now()),
        )
        .first(),
    );

    if (!profile) {
      return {
        profile: null,
        organizations: [],
        memberships: [],
        shops: [],
        shopSettings: [],
        inboundEmailRoutes: [],
        hasCompletedOnboarding: false,
        hasPendingInvitation,
        activeOrganizationId: undefined,
      };
    }

    const memberships = await ctx.db
      .query("memberships")
      .withIndex("by_profileId", (q) => q.eq("profileId", profile._id))
      .take(20);

    const organizations = (
      await Promise.all(memberships.map((membership) => ctx.db.get(membership.organizationId)))
    ).filter((organization) => organization !== null);

    const activeOrganization =
      organizations.find((organization) => organization._id === profile.activeOrganizationId) ??
      organizations[0];
    const shops = activeOrganization
      ? await ctx.db
          .query("shops")
          .withIndex("by_organizationId_and_shopifyImportDomain", (q) =>
            q.eq("organizationId", activeOrganization._id).eq("shopifyImportDomain", undefined),
          )
          .take(20)
      : [];

    const shopSettings = (
      await Promise.all(
        shops.map((shop) =>
          ctx.db
            .query("shopSettings")
            .withIndex("by_shopId", (q) => q.eq("shopId", shop._id))
            .unique(),
        ),
      )
    ).filter((settings) => settings !== null);

    const inboundEmailRoutes = (
      await Promise.all(
        shops.map((shop) =>
          ctx.db
            .query("inboundEmailRoutes")
            .withIndex("by_shopId_and_status", (q) =>
              q.eq("shopId", shop._id).eq("status", "active"),
            )
            .take(1),
        ),
      )
    )
      .flat()
      .filter((route) => route !== null);

    return {
      profile,
      organizations,
      memberships,
      shops,
      shopSettings,
      inboundEmailRoutes,
      hasCompletedOnboarding: memberships.length > 0,
      hasPendingInvitation,
      activeOrganizationId: activeOrganization?._id,
    };
  },
});

export const requireOnboarded = query({
  args: {},
  handler: async (ctx) => {
    const { profile } = await requireProfile(ctx);
    const membership = await ctx.db
      .query("memberships")
      .withIndex("by_profileId", (q) => q.eq("profileId", profile._id))
      .take(1);

    if (membership.length === 0) {
      return {
        hasCompletedOnboarding: false,
      };
    }

    return {
      hasCompletedOnboarding: true,
    };
  },
});
