import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx, mutation, query } from "./_generated/server";
import { getMembership, requireMembership } from "./lib/authorization";
import { normalizedEmail } from "./lib/commerceModel";

const invitationLifetime = 7 * 86_400_000;

async function inviteAgent(
  ctx: MutationCtx,
  organizationId: Id<"organizations">,
  owner: Doc<"memberships">,
  address: string,
  name: string,
) {
  const email = normalizedEmail(address);
  const displayName = name.trim();
  if (!email || displayName.length > 80 || /[\p{C}\p{Zl}\p{Zp}]/u.test(displayName))
    throw new ConvexError("InvalidInvitation");
  const ownerProfile = await ctx.db.get(owner.profileId);
  if (email === ownerProfile?.email?.toLowerCase()) throw new ConvexError("AlreadyTeamMember");
  const profile = await ctx.db
    .query("profiles")
    .withIndex("by_email", (q) => q.eq("email", email))
    .first();
  if (profile && (await getMembership(ctx, organizationId, profile._id)))
    throw new ConvexError("AlreadyTeamMember");
  const current = await ctx.db
    .query("teamInvitations")
    .withIndex("by_organizationId_and_email", (q) =>
      q.eq("organizationId", organizationId).eq("email", email),
    )
    .unique();
  const now = Date.now();
  if (
    current?.state === "pending" &&
    current.expiresAt > now &&
    current.displayName === displayName
  )
    return current._id;
  const invitation = {
    organizationId,
    email,
    displayName,
    state: "pending" as const,
    invitedBy: owner.profileId,
    expiresAt: now + invitationLifetime,
    createdAt: now,
  };
  if (current) {
    await ctx.db.replace(current._id, invitation);
    return current._id;
  }
  return await ctx.db.insert("teamInvitations", invitation);
}

export const invite = mutation({
  args: { organizationId: v.id("organizations"), email: v.string(), name: v.string() },
  returns: v.id("teamInvitations"),
  handler: async (ctx, { organizationId, email, name }) => {
    const { membership } = await requireMembership(ctx, organizationId);
    if (membership.role !== "owner") throw new ConvexError("Forbidden");
    return await inviteAgent(ctx, organizationId, membership, email, name);
  },
});

// Used by deployment operators to provision an explicitly requested account.
export const provisionAgent = internalMutation({
  args: { organizationId: v.id("organizations"), email: v.string(), name: v.string() },
  returns: v.id("teamInvitations"),
  handler: async (ctx, { organizationId, email, name }) => {
    const owner = await ctx.db
      .query("memberships")
      .withIndex("by_organizationId_and_role", (q) =>
        q.eq("organizationId", organizationId).eq("role", "owner"),
      )
      .first();
    if (!owner || !(await ctx.db.get(organizationId)))
      throw new ConvexError("OrganizationNotFound");
    return await inviteAgent(ctx, organizationId, owner, email, name);
  },
});

export const setShopRestrictions = internalMutation({
  args: { membershipId: v.id("memberships"), shopIds: v.array(v.id("shops")) },
  returns: v.null(),
  handler: async (ctx, { membershipId, shopIds }) => {
    const membership = await ctx.db.get(membershipId);
    if (!membership || (membership.role !== "agent" && membership.role !== "viewer")) {
      throw new ConvexError("InvalidRestrictedMembership");
    }
    const uniqueShopIds = [...new Set(shopIds)];
    if (uniqueShopIds.length > 100) throw new ConvexError("TooManyShopRestrictions");
    const shops = await Promise.all(uniqueShopIds.map((id) => ctx.db.get(id)));
    if (shops.some((shop) => shop?.organizationId !== membership.organizationId)) {
      throw new ConvexError("InvalidShopRestrictions");
    }
    await ctx.db.patch(membershipId, {
      restrictedShopIds: uniqueShopIds.length ? uniqueShopIds : undefined,
      updatedAt: Date.now(),
    });
    return null;
  },
});

export const revoke = mutation({
  args: { invitationId: v.id("teamInvitations") },
  returns: v.null(),
  handler: async (ctx, { invitationId }) => {
    const invitation = await ctx.db.get(invitationId);
    if (!invitation) throw new ConvexError("InvitationNotFound");
    const { membership } = await requireMembership(ctx, invitation.organizationId);
    if (membership.role !== "owner") throw new ConvexError("Forbidden");
    if (invitation.state === "pending") await ctx.db.patch(invitationId, { state: "revoked" });
    return null;
  },
});

export const list = query({
  args: { organizationId: v.id("organizations") },
  handler: async (ctx, { organizationId }) => {
    const { membership } = await requireMembership(ctx, organizationId);
    const canInvite = membership.role === "owner";
    const members = await ctx.db
      .query("memberships")
      .withIndex("by_organizationId", (q) => q.eq("organizationId", organizationId))
      .take(50);
    const invitations = canInvite
      ? await ctx.db
          .query("teamInvitations")
          .withIndex("by_organizationId_and_state", (q) =>
            q.eq("organizationId", organizationId).eq("state", "pending"),
          )
          .order("desc")
          .take(50)
      : [];
    return {
      canInvite,
      members: await Promise.all(
        members.map(async (member) => {
          const profile = await ctx.db.get(member.profileId);
          return {
            id: member._id,
            name: member.displayName || profile?.name || "Membre",
            email: canInvite ? (profile?.email ?? null) : null,
            role: member.role,
          };
        }),
      ),
      invitations: invitations.map((item) => ({
        id: item._id,
        name: item.displayName,
        email: item.email,
        expiresAt: item.expiresAt,
      })),
    };
  },
});

export const selectOrganization = mutation({
  args: { organizationId: v.id("organizations") },
  returns: v.null(),
  handler: async (ctx, { organizationId }) => {
    const { profile } = await requireMembership(ctx, organizationId);
    await ctx.db.patch(profile._id, { activeOrganizationId: organizationId });
    return null;
  },
});
