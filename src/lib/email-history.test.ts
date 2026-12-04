import { expect, test } from "vitest";
import { splitEmailHistory } from "./email-history";

test.each([
  "Le lun. 16 nov. 2026 à 10:30,\nSupport <support@example.com> a écrit :\n> Votre colis est parti.",
  "On Nov 16, 2026, Support <support@example.com> wrote:\nYour order has shipped.",
  "El 16 nov 2026, Soporte <support@example.com> escribió:\nTu pedido está en camino.",
  "Am 16.11.2026 schrieb Support <support@example.com>:\nIhre Bestellung wurde versandt.",
  "________________________________\nDe : Support\nEnvoyé : lundi 16 novembre\nObjet : Commande\nVotre colis est parti.",
  "-----Original Message-----\nYour order has shipped.",
  "> Votre colis est parti.\n> Voici votre numéro de suivi.",
])("folds trailing email history while preserving the original quote", (history) => {
  const text = "Bonjour,\n\nMerci pour votre réponse.";
  expect(splitEmailHistory(`${text}\n\n${history}`)).toEqual({ text, history });
});

test.each([
  "Bonjour.\n\nLe 16 nov. 2026, Support a écrit :\n> Avez-vous reçu le colis ?\nNon, je ne l’ai pas reçu.",
  "Bonjour.\nFrom: le service client\nNous avons reçu votre demande.",
  "-----Message transféré-----\nBonjour, je n’ai pas reçu mon colis.",
  "> Je n’ai pas reçu mon colis.\n> Pouvez-vous m’aider ?",
])("keeps the only message or inline answers visible", (text) => {
  expect(splitEmailHistory(text)).toEqual({ text, history: "" });
});

test("keeps a new paragraph immediately above a reply attribution", () => {
  const text = "Bonjour.\nLe colis n’est pas arrivé.";
  const history = "Le 16 nov. 2026, Support a écrit :\n> Votre colis est arrivé.";
  expect(splitEmailHistory(`${text}\n${history}`)).toEqual({ text, history });
});
