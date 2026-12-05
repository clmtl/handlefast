import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { authComponent } from "../auth";

export const roles = ["owner", "admin", "agent", "viewer"] as const;

export type Role = (typeof roles)[number];
export type AppCtx = QueryCtx | MutationCtx;

export type AuthUser = {
  _id: string;
  email: string;
  emailVerified: boolean;
  name: string;
  image?: string | null;
};

export type AuthContext = {
  authUser: AuthUser;
  tokenIdentifier: string;
};

const managementRoles = new Set<Role>(["owner", "admin"]);

export async function requireAuthContext(ctx: AppCtx): Promise<AuthContext> {
  const [authUser, identity] = await Promise.all([
    authComponent.safeGetAuthUser(ctx),
    ctx.auth.getUserIdentity(),
  ]);

  if (!identity || !authUser) {
    throw new ConvexError("Unauthenticated");
  }

  if (!authUser.emailVerified) {
    throw new ConvexError("EmailVerificationRequired");
  }

  return {
    authUser,
    tokenIdentifier: identity.tokenIdentifier,
  };
}

export async function getProfileByAuthUserId(ctx: AppCtx, authUserId: string) {
  return await ctx.db
    .query("profiles")
    .withIndex("by_authUserId", (q) => q.eq("authUserId", authUserId))
    .unique();
}

export async function requireProfile(ctx: AppCtx) {
  const auth = await requireAuthContext(ctx);
  const profile = await getProfileByAuthUserId(ctx, auth.authUser._id);

  if (!profile) {
    throw new ConvexError("OnboardingRequired");
  }

  return {
    ...auth,
    profile,
  };
}

export async function getMembership(
  ctx: AppCtx,
  organizationId: Id<"organizations">,
  profileId: Id<"profiles">,
) {
  return await ctx.db
    .query("memberships")
    .withIndex("by_organizationId_and_profileId", (q) =>
      q.eq("organizationId", organizationId).eq("profileId", profileId),
    )
    .unique();
}

export async function requireMembership(ctx: AppCtx, organizationId: Id<"organizations">) {
  const auth = await requireProfile(ctx);
  const membership = await getMembership(ctx, organizationId, auth.profile._id);

  if (!membership) {
    throw new ConvexError("Forbidden");
  }

  return {
    ...auth,
    membership,
  };
}

export function hasShopAccess(membership: Doc<"memberships">, shopId: Id<"shops">) {
  return !membership.restrictedShopIds?.includes(shopId);
}

export async function listVisibleShops(ctx: AppCtx, membership: Doc<"memberships">, limit: number) {
  const shops = await ctx.db
    .query("shops")
    .withIndex("by_organizationId_and_shopifyImportDomain", (q) =>
      q.eq("organizationId", membership.organizationId).eq("shopifyImportDomain", undefined),
    )
    .take(limit + (membership.restrictedShopIds?.length ?? 0));
  return shops.filter((shop) => hasShopAccess(membership, shop._id)).slice(0, limit);
}

export async function requireShopMembership(ctx: AppCtx, shopId: Id<"shops">) {
  const shop = await ctx.db.get(shopId);

  if (!shop) {
    throw new ConvexError("ShopNotFound");
  }

  const auth = await requireMembership(ctx, shop.organizationId);
  if (!hasShopAccess(auth.membership, shopId)) throw new ConvexError("Forbidden");

  return {
    ...auth,
    shop,
  };
}

export async function requireInboxScope(
  ctx: AppCtx,
  { shopId, organizationId }: { shopId?: Id<"shops">; organizationId?: Id<"organizations"> },
) {
  if (shopId && !organizationId) {
    const { shop, membership } = await requireShopMembership(ctx, shopId);
    return { shopId: shop._id, organizationId: shop.organizationId, membership };
  }
  if (organizationId && !shopId) {
    const { membership } = await requireMembership(ctx, organizationId);
    return { shopId: undefined, organizationId, membership };
  }
  throw new ConvexError("InboxScopeRequired");
}

export function assertCanManageOrganization(membership: Doc<"memberships">) {
  if (!managementRoles.has(membership.role)) {
    throw new ConvexError("Forbidden");
  }
}

export function normalizeRole(role: string): Role {
  if (roles.includes(role as Role)) {
    return role as Role;
  }

  throw new ConvexError("InvalidRole");
}
