"use node";
import type { FunctionArgs } from "convex/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { inspect } from "./claimProvider";
import { analyze, digest, nonce, pictures } from "./lib/claimEvidence";
import {
  type Analysis,
  agreement,
  extraAllowed,
  hour,
  nextStep,
  riskHold,
} from "./lib/claimPolicy";
import type { ClaimSpec } from "./lib/claimSupplier";
import { accessToken, currentThread } from "./lib/gmailApi";
import { readProduct, searchProducts } from "./lib/productCatalog";
import { shipmentTrackingUrl } from "./lib/storefrontTrackingShops";

type Finish = Omit<FunctionArgs<typeof internal.claimCases.finish>, "id" | "token">;
export const process = internalAction({
  args: { id: v.id("productClaims") },
  returns: v.null(),
  handler: async (ctx, { id }): Promise<null> => {
    const j = await ctx.runMutation(internal.claimCases.lock, { id });
    if (!j) return null;
    const { token, c } = j;
    let a: Analysis | undefined = c.analysis;
    const finish = (data: Finish): Promise<null> =>
      ctx.runMutation(internal.claimCases.finish, { id, token, a, ...data });
    const hold = (note: string, refund = false) => finish({ action: "manual", note, refund });
    const fresh = async () => {
      const conn = await ctx.runQuery(internal.gmailConnections.credentials, { id: j.gmail });
      if (!conn) throw Error("NoGmail");
      await currentThread(
        await accessToken(conn),
        { id: j.gmail, threadId: j.thread, after: j.after, earlier: j.earlier, strictThread: true },
        {
          from: "",
          reply_to: "",
          subject: "",
          to: [],
          text: "",
          headers: { "In-Reply-To": j.messageId },
        },
      );
    };
    try {
      const images =
        j.count && (!a || c.state === "scheduled")
          ? await pictures(j.raw ? await ctx.storage.get(j.raw) : null, j.count)
          : [];
      const hash = digest(images.map((x) => digest(x)).join("/"));
      a ??= await analyze(
        {
          latest: j.body,
          context: j.prompt,
          previous: j.previous,
          offer: !!c.ticketId,
          items: j.items,
        },
        images,
      );
      if (riskHold(j.body, a))
        return hold(
          a.unsafe || a.kind === "danger"
            ? "Urgent · Risque produit ou litige. Relire le brouillon."
            : "Cas ambigu. Vérification humaine nécessaire.",
          a.asksRefund,
        );
      if (c.state === "scheduled" && hash !== c.evidenceHash)
        return hold("Les pièces jointes ont changé.");
      const line = j.items[a.line],
        item = line
          ? [line.title, line.variant].filter(Boolean).join(" · ").slice(0, 250)
          : undefined;
      if (a.asksRefund || a.kind === "refund") {
        const live =
          c.orderId && line ? await inspect(ctx, c.orderId, c.shopId).catch(() => null) : null;
        const l = live?.items[a.line];
        return finish({
          action: "refund",
          note: "Remboursement à valider et à effectuer manuellement. Vérifier la preuve et le montant de l’article.",
          item,
          cents: l?.quantity === 1 ? l.paid : undefined,
          hash,
        });
      }
      if (a.kind === "wear" && !c.ticketId)
        return finish({
          action: images.length ? "manual" : "wear",
          note: "Défaut après usage. Vérifier les circonstances et les photos, sans refus automatique.",
          hash,
          item,
        });
      if (images.length && (!a.safeImage || !a.clear))
        return hold("Photos à vérifier manuellement. Aucun transfert automatique.");
      const kind = a.kind;
      if (!c.ticketId && !images.length && (kind === "wrong" || kind === "defect")) {
        if (j.previous) return hold("Preuve encore manquante. Ne pas répéter la demande.");
        return finish({
          action: kind === "wrong" ? "label" : "ask",
          item,
          hash,
          note:
            kind === "wrong" ? "Photo et étiquette produit demandées" : "Photo ou vidéo demandée",
        });
      }
      if (!c.orderId || !line || line.quantity < 1 || (c.ticketId && c.spec?.item !== line.id))
        return hold("Identifier la commande et l’article concernés.");
      const { flow, items, domain } = await inspect(ctx, c.orderId, c.shopId);
      const l = items[a.line];
      if (!l || l.id !== line.id || !l.tracking || !flow || flow.data.ticketUnavailable)
        return hold("Commande, suivi ou disponibilité Flowpallet à vérifier.");
      const { bound, data } = flow;
      const cents = l.quantity === 1 ? l.paid : undefined;
      if (c.ticketId) {
        if (!c.spec || !c.openedAt || !c.fingerprint || !c.original || c.original !== l.tracking)
          return hold("Le dossier a changé.");
        if (c.state === "tracking" && c.authorizedAt) {
          const num = await bound.replacementTracking(c.original, c.authorizedAt);
          if (!num)
            return Date.now() - c.authorizedAt < 7 * 24 * hour
              ? finish({ poll: true, note: "Renvoi confirmé. En attente du nouveau suivi." })
              : hold("Expédition du remplacement à vérifier.");
          const link = shipmentTrackingUrl(domain, num);
          return link && num !== c.original
            ? finish({ action: "tracking", note: "Remplacement expédié", link })
            : hold("Nouveau suivi à vérifier.");
        }
        const thread = {
          spec: c.spec,
          fingerprint: c.fingerprint,
          photos: c.photoCount,
          reminders: c.reminders,
          authorized: !!c.authorizedAt,
        };
        const status = await bound.claimThread(thread, c.ticketId);
        if (status === "manual") {
          const refund = data.ticket?.messages.some(
            (m) =>
              /\b(refund|unavailable|out of stock|cannot replace|fees? required|payment required)\b/i.test(
                m.text,
              ) && !m.text.includes("HF-"),
          );
          return hold(
            "Réponse ou état Flowpallet à examiner. Aucun frais, renvoi ou remboursement engagé.",
            !!refund,
          );
        }
        if (status === "booked")
          return finish({
            action: "booked",
            note: "Remplacement gratuit confirmé. Suivi attendu.",
          });
        if (status === "free") {
          if (c.spec.kind === "description") return hold("Fiche produit à vérifier.");
          if (!a.wantsReplacement || !agreement(j.body)) {
            if ((j.previous && c.state !== "open") || kind === "accept")
              return hold("Accord de remplacement à confirmer avec le client.");
            return finish({
              action: "offer",
              note: "Remplacement gratuit proposé. Accord explicite du client attendu.",
            });
          }
          if (c.state === "new") {
            if (kind !== "accept" || images.length) return hold("Accord à vérifier.");
            return finish({
              hash,
              note: "Accord reçu. Nouvelle vérification avant la demande de renvoi.",
            });
          }
          await fresh();
          if (
            !(await ctx.runMutation(internal.claimCases.reserve, {
              id,
              token,
              effect: "authorize",
            }))
          )
            return hold(
              "Accord reçu. Vérifier la variante et le stock puis valider manuellement le renvoi. Aucun renvoi demandé.",
            );
          if ((await bound.claimThread(thread, c.ticketId, "authorize")) !== "free")
            throw Error("Changed");
          return finish({
            poll: true,
            note: "Renvoi gratuit demandé. Attente de la confirmation de prise en charge.",
          });
        }
        if (kind === "accept" && !c.authorizedAt) return hold("Offre gratuite à revérifier.");
        const op = nextStep(Date.now() - (c.authorizedAt ?? c.openedAt), c.reminders);
        if (op === "manual" || (op === "day" && !c.reminders))
          return hold("Plus de 24 h sans confirmation. Reprendre le dossier.");
        if (op === "wait")
          return finish({
            poll: true,
            note: c.authorizedAt
              ? "Renvoi demandé. Confirmation attendue."
              : c.reminders
                ? "Relance à 6 h envoyée"
                : "Ticket ouvert. Réponse attendue.",
          });
        await fresh();
        if (!(await ctx.runMutation(internal.claimCases.reserve, { id, token, effect: op })))
          return hold("Relance à vérifier.");
        if ((await bound.claimThread(thread, c.ticketId, op)) !== status) throw Error("Changed");
        return finish({
          poll: true,
          note: op === "six" ? "Relance à 6 h envoyée" : "Relance à 24 h envoyée. Reprise humaine.",
        });
      }
      if (
        kind === "accept" ||
        bound.activeId ||
        data.trackingUnavailable ||
        data.parcels.some(
          (p) =>
            p.degraded ||
            (p.confirmLocally &&
              !j.verifiedTracking.some((s) => s.number === p.number && s.status === p.status)),
        )
      )
        return hold("Ticket existant ou données logistiques à vérifier.");
      const parcels = data.parcels.filter(
        (p) => p.number === l.tracking || p.localNumber === l.tracking,
      );
      if (parcels.length !== 1) return hold("Rattachement du colis à vérifier.");
      const parcel = parcels[0];
      if (
        kind === "missing" &&
        parcel.status === "InTransit" &&
        data.parcels.some((p) => p !== parcel && p.status === "Delivered") &&
        items.some(
          (other) =>
            other.tracking &&
            other.tracking !== l.tracking &&
            data.parcels.some(
              (p) =>
                p.status === "Delivered" &&
                [p.number, p.localNumber].includes(other.tracking ?? ""),
            ),
        )
      ) {
        const link = shipmentTrackingUrl(domain, parcel.number);
        if (link)
          return finish({
            action: "second",
            link,
            item,
            hash,
            note: "Deuxième colis en cours de livraison",
          });
      }
      if (parcel.status !== "Delivered" || data.parcels.some((p) => p.status !== "Delivered"))
        return hold("Vérifier la livraison et les colis séparés.");
      if (kind === "extra") {
        if (
          !extraAllowed(a, l.price) ||
          data.parcels.length !== 1 ||
          items.length !== 1 ||
          images.length
        )
          return hold("Surplus supérieur à 50 € ou origine à vérifier.");
        return finish({
          action: "extra",
          hash,
          item,
          cents: l.price * a.extra,
          note: "Surplus identique de 50 € maximum à conserver.",
        });
      }
      if (kind === "missing" && !images.length && !j.previous)
        return finish({
          action: "missing",
          hash,
          item,
          note: "Photo du contenu demandée si disponible.",
        });
      if (
        (kind !== "defect" && kind !== "wrong" && kind !== "missing" && kind !== "description") ||
        line.quantity !== 1 ||
        (j.previous && j.previous !== kind)
      )
        return hold("Article ou motif à vérifier.");
      if (kind === "description") {
        const matches = (await searchProducts(domain, line.title)).filter(
          (m) => m.title === line.title,
        );
        if (matches.length !== 1) return hold("Fiche produit à vérifier · référence incertaine.");
        const product = await readProduct(domain, matches[0].handle);
        if (product.title !== line.title || !product.description)
          return hold("Fiche produit à vérifier · comparaison manuelle.");
        if (c.state === "new") {
          const comparison = await analyze(
            { latest: j.body, items: j.items, listing: product.description },
            images,
          );
          if (comparison.kind !== "description" || riskHold(j.body, comparison))
            return hold("Fiche produit à vérifier · écart à examiner.");
        }
        if (!images.length && !j.previous)
          return finish({
            action: "description",
            hash,
            item,
            note: "Fiche produit à vérifier · comparer la description et les photos.",
          });
      }
      const s: ClaimSpec = c.spec ?? { item: l.id, quantity: 1, kind, key: nonce(8) };
      const api = await bound.productClaim(s);
      const base = {
        action: "opened" as const,
        hash,
        item,
        cents,
        original: l.tracking,
        s,
        fingerprint: api.fingerprint,
        photoCount: images.length,
      };
      if (c.state === "new")
        return finish({ ...base, note: "Vérification programmée avant ouverture du ticket." });
      if (
        c.state !== "scheduled" ||
        c.choice !== "opened" ||
        !c.spec ||
        api.fingerprint !== c.fingerprint ||
        c.original !== l.tracking ||
        c.cents !== cents
      )
        throw Error("Changed");
      await fresh();
      const keys = images.map(() => nonce(32));
      const photos = [];
      let reserved = false;
      try {
        for (const [i, image] of images.entries())
          photos.push({
            storageId: await ctx.storage.store(
              new Blob([new Uint8Array(image)], { type: "image/jpeg" }),
            ),
            hash: digest(keys[i]),
          });
        reserved = await ctx.runMutation(internal.claimCases.reserve, {
          id,
          token,
          effect: "open",
          photos,
        });
        if (!reserved) throw Error("Changed");
        const ticketId = await api.open(
          keys.map((key) => `${globalThis.process.env.CONVEX_SITE_URL}/claim-photo/${key}.jpg`),
        );
        return await finish({
          ...base,
          ticketId,
          note:
            kind === "description"
              ? "Fiche produit à vérifier · ticket ouvert, décision humaine."
              : "Ticket ouvert. Réponse attendue.",
        });
      } finally {
        if (!reserved) for (const p of photos) await ctx.storage.delete(p.storageId);
      }
    } catch {
      return hold(
        "Contrôler le fil, les justificatifs et le statut Flowpallet avant toute action. Aucun nouvel essai automatique.",
        a?.asksRefund,
      );
    }
  },
});
export const checkProcess = internalAction({
  args: {},
  returns: v.boolean(),
  handler: async () => {
    const a = await analyze(
      {
        latest: "Bonjour, ma trousse est arrivée avec la fermeture cassée, comment faire ?",
        items: [{ title: "Trousse" }],
      },
      [],
    );
    return (
      a.kind === "defect" &&
      a.line === 0 &&
      !riskHold("", a) &&
      !a.wantsReplacement &&
      !a.asksRefund
    );
  },
});
