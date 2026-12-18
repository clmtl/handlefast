import type { Category } from "./emailClassificationPolicy";
import { copy, type SavLanguage } from "./savCopy";
import { shipmentTrackingUrl } from "./storefrontTrackingShops";

export const AUTO_REPLY_DELAY = 15 * 60_000;
export const PROCESS_VERSION = 2;

export type SavFacts = {
  orderName?: string;
  trackingUrls: string[];
  statuses: string[];
  preparing: boolean;
  missingOrder: boolean;
  hasReference: boolean;
  domain?: string;
  number?: string;
  local?: boolean;
  deliveredAt?: number;
  timezone?: string;
  recentScan?: string;
  firstContact?: boolean;
  firstName?: string;
  confirmedOrigin?: boolean;
  explicitChina?: boolean;
  hasEmail?: boolean;
  originQuestion?: "none" | "shipping" | "quality";
  mentionPolicy?: boolean;
};

export type ProcessRule = {
  id: string;
  category: Category;
  condition: string;
  render: (language: SavLanguage, facts: SavFacts) => string | null;
};

function render(
  kind: "status" | "missing" | "delivered" | "origin",
  language: SavLanguage,
  f: SavFacts,
) {
  const c = copy[language];
  const greeting =
    c.hello +
    (f.firstName && /^\p{L}[\p{L}\p{M}'’-]{0,34}$/u.test(f.firstName) ? ` ${f.firstName}` : "") +
    ",";
  const parts: string[] = [greeting, c.thanks];
  const origin = f.originQuestion && f.originQuestion !== "none";
  if (origin && (!f.explicitChina || !f.confirmedOrigin || !f.orderName)) return null;
  if (f.explicitChina && !origin) return null;
  if (kind === "missing") {
    if (
      !f.missingOrder ||
      f.orderName ||
      origin ||
      (f.hasReference && f.hasEmail) ||
      !f.firstContact
    )
      return null;
    parts.push(f.hasReference ? c.email : f.hasEmail ? c.number : c.missing, c.help);
  } else if (kind === "origin") {
    if (!origin) return null;
  } else if (!f.orderName || f.missingOrder) return null;
  else if (kind === "delivered") {
    if (
      !f.firstContact ||
      f.statuses.length !== 1 ||
      f.statuses[0] !== "Delivered" ||
      !f.deliveredAt ||
      !f.timezone ||
      origin
    )
      return null;
    const date = new Intl.DateTimeFormat(language, {
      dateStyle: "long",
      timeZone: f.timezone,
    }).format(f.deliveredAt);
    parts.push(c.lost.replace("{date}", date), c.lostNext);
  } else {
    if (f.preparing && f.statuses.length === 0 && /^#?[\w-]{1,60}$/.test(f.orderName)) {
      parts.push(c.prep.replace("{order}", f.orderName));
    } else {
      const url = f.domain && f.number && shipmentTrackingUrl(f.domain, f.number);
      if (!url || f.statuses.length !== 1 || f.trackingUrls[0] !== url) return null;
      const status = f.statuses[0];
      if (status === "InfoReceived") parts.push(c.label);
      else if (status === "InTransit") parts.push(f.local ? c.local : c.moving);
      else if (status === "OutForDelivery") parts.push(c.today);
      else return null;
      if (f.recentScan) parts.push(f.recentScan);
      parts.push(`${c.track}\n${url}`);
    }
    if (f.statuses[0] !== "OutForDelivery" || f.mentionPolicy)
      parts.push(c.delay + (f.mentionPolicy ? ` ${c.where}` : ""));
    if (f.statuses[0] === "InTransit" && !f.local) parts.push(c.within);
  }
  if (origin) {
    parts.push(c.origin);
    if (f.originQuestion === "quality") parts.push(c.quality);
  }
  if (kind === "status") parts.push(c.closing);
  return [...parts, c.bye].join("\n\n");
}

export const approvedRules: readonly ProcessRule[] = [
  {
    id: "status",
    category: "order_status",
    condition:
      "Demande simple de suivi ou délai de la commande identifiée. Aucun incident, blocage ou retard signalé. Peut inclure une question explicite sur une expédition depuis la Chine.",
    render: (l, f) => render("status", l, f),
  },
  ...(["order_status", "order_confirmation"] as const).map(
    (category): ProcessRule => ({
      id: "missing",
      category,
      condition:
        "Première demande de suivi sans commande identifiée. Il manque le numéro de commande ou l’adresse utilisée à l’achat. Aucun renvoi de confirmation demandé.",
      render: (l, f) => render("missing", l, f),
    }),
  ),
  {
    id: "delivered",
    category: "delivery_issue",
    condition:
      "Uniquement première réclamation pour colis indiqué livré mais non reçu. Aucune vérification déjà effectuée, aucune action demandée.",
    render: (l, f) => render("delivered", l, f),
  },
  {
    id: "origin",
    category: "order_status",
    condition:
      "Question explicite sur une expédition de la commande depuis la Chine, éventuellement inquiétude sur la qualité, sans autre demande.",
    render: (l, f) => render("origin", l, f),
  },
];
