// Keep existing sessions and Google popup redirects working on the original production host.
const liveOrigins = ["https://app.handlefast.io", "https://handlefast.bk201li.workers.dev"];

export function productionOrigins(siteUrl: string) {
  return liveOrigins.includes(siteUrl) ? liveOrigins : [];
}

export function gmailRedirectOrigin(siteUrl: string, origin?: string) {
  return origin && productionOrigins(siteUrl).includes(origin) ? origin : new URL(siteUrl).origin;
}
