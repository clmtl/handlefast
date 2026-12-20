// Keep existing sessions and Google popup redirects working on the original production host.
const liveOrigins = ["https://app.handlefast.io", "https://handlefast.bk201li.workers.dev"];

export function productionOrigins(siteUrl: string) {
  // The backup is for sign-in and daily use. Google grants stay on registered origins.
  return liveOrigins.includes(siteUrl) ? [...liveOrigins, "https://handlefast.shopifast.io"] : [];
}

export function oauthRedirectOrigin(siteUrl: string, origin?: string) {
  return origin && liveOrigins.includes(siteUrl) && liveOrigins.includes(origin)
    ? origin
    : new URL(siteUrl).origin;
}

export const gmailRedirectOrigin = oauthRedirectOrigin;
