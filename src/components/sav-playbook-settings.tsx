import { useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { useId, useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { TrackingNoticeList } from "./tracking-notice-list";
import { Button } from "./ui/button";
import { NativeSelect, NativeSelectOption } from "./ui/native-select";
import { Skeleton } from "./ui/skeleton";

type Settings = FunctionReturnType<typeof api.savPlaybook.settings>;
type Profile = Settings["profile"];
type Procedure = Settings["procedures"][number];

const profileFields = {
  voice: "Ton de marque, registre, formules et émojis",
  brandFacts: "Informations et engagements de la marque",
  shipping: "Pays desservis et délais de livraison",
  discounts: "Offres actives, codes et dates de validité",
  fulfillmentHandoff: "Contact et consignes pour le fournisseur ou la logistique",
  returnedAddress: "Réexpédition en cas d’erreur d’adresse, frais et devise",
  declarationUrl: "Lien vers l’attestation de non-livraison",
  wrongItemOffer: "Geste commercial autorisé pour un mauvais article",
  returnPolicy: "Délai, état de l’article, exceptions et frais de retour",
  returnAddress: "Adresse de retour",
  returnOptions: "Alternatives de retour, montants et conditions",
} satisfies Record<Exclude<keyof Profile, "stalledDays" | "returnFlow">, string>;

const textArea =
  "mt-1.5 min-h-20 w-full rounded-md border bg-background p-2.5 text-sm font-normal focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-70";

export function SavPlaybookSettings({ shopId }: { shopId: Id<"shops"> }) {
  const sectionId = useId();
  const data = useQuery(api.savPlaybook.settings, { shopId });
  const [selected, setSelected] = useState("profile");
  if (!data) return <Skeleton className="h-40 w-full max-w-3xl" />;
  const procedure = data.procedures.find(({ id }) => id === selected);
  return (
    <section className="mx-auto max-w-5xl space-y-5">
      <header>
        <h1 className="text-2xl font-semibold">Process et modèles SAV</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Personnalise les consignes et les modèles que Handlefast adapte à chaque client.
        </p>
      </header>
      <div className="grid items-start gap-4 md:grid-cols-[15rem_minmax(0,1fr)]">
        <label htmlFor={sectionId} className="rounded-xl border bg-card p-4 text-sm font-medium">
          Paramètres à modifier
          <NativeSelect
            id={sectionId}
            className="mt-2 w-full"
            value={selected}
            onChange={(event) => setSelected(event.target.value)}
          >
            <NativeSelectOption value="profile">Politiques de la boutique</NativeSelectOption>
            {[...new Set(data.procedures.map(({ group }) => group))].map((group) => (
              <optgroup key={group} label={group}>
                {data.procedures
                  .filter((item) => item.group === group)
                  .map(({ id, label }) => (
                    <NativeSelectOption key={id} value={id}>
                      {label}
                    </NativeSelectOption>
                  ))}
              </optgroup>
            ))}
          </NativeSelect>
        </label>
        {procedure ? (
          <ProcedureForm
            key={procedure.id}
            shopId={shopId}
            procedure={procedure}
            canManage={data.canManage}
          />
        ) : (
          <ProfileForm
            key={shopId}
            shopId={shopId}
            values={data.profile}
            canManage={data.canManage}
          />
        )}
      </div>
    </section>
  );
}

function ProfileForm({
  shopId,
  values,
  canManage,
}: {
  shopId: Id<"shops">;
  values: Profile;
  canManage: boolean;
}) {
  const returnFlowId = useId();
  const save = useMutation(api.savPlaybook.saveProfile);
  const [profile, setProfile] = useState(values);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  return (
    <form
      className="space-y-4 rounded-xl border bg-card p-4 sm:p-5"
      onSubmit={async (event) => {
        event.preventDefault();
        setSaving(true);
        setMessage("");
        try {
          await save({ shopId, profile });
          setMessage("Politiques enregistrées.");
        } catch {
          setMessage(
            "Impossible d’enregistrer les politiques. Vérifie notamment le lien HTTPS et le seuil de suivi.",
          );
        } finally {
          setSaving(false);
        }
      }}
    >
      <h2 className="font-semibold">Politiques de la boutique</h2>
      <fieldset disabled={!canManage || saving} className="grid gap-4 sm:grid-cols-2">
        {(Object.entries(profileFields) as [keyof typeof profileFields, string][]).map(
          ([key, label]) => (
            <label key={key} className="block text-sm font-medium">
              {label}
              <textarea
                className={textArea}
                maxLength={1500}
                value={profile[key] ?? ""}
                onChange={(event) => setProfile({ ...profile, [key]: event.target.value })}
              />
            </label>
          ),
        )}
        <label className="block text-sm font-medium">
          Jours sans mouvement avant recherche
          <input
            className="mt-1.5 block w-full rounded-md border bg-background p-2 text-sm"
            type="number"
            min={1}
            max={90}
            required
            value={Number.isNaN(profile.stalledDays) ? "" : profile.stalledDays}
            onChange={(event) =>
              setProfile({ ...profile, stalledDays: event.target.valueAsNumber })
            }
          />
        </label>
        <label htmlFor={returnFlowId} className="block text-sm font-medium">
          Parcours de retour
          <NativeSelect
            className="mt-1.5 w-full"
            id={returnFlowId}
            value={profile.returnFlow}
            onChange={(event) =>
              setProfile({ ...profile, returnFlow: event.target.value as Profile["returnFlow"] })
            }
          >
            <NativeSelectOption value="direct">Retour direct</NativeSelectOption>
            <NativeSelectOption value="alternatives">Une ou deux alternatives</NativeSelectOption>
            <NativeSelectOption value="sequential">Alternatives successives</NativeSelectOption>
          </NativeSelect>
        </label>
      </fieldset>
      {canManage && (
        <Button type="submit" disabled={saving}>
          Enregistrer les politiques
        </Button>
      )}
      {message && (
        <p role="status" className="text-sm">
          {message}
        </p>
      )}
    </form>
  );
}

function ProcedureForm({
  shopId,
  procedure,
  canManage,
}: {
  shopId: Id<"shops">;
  procedure: Procedure;
  canManage: boolean;
}) {
  const noticeModeId = useId();
  const save = useMutation(api.savPlaybook.saveProcedure);
  const [enabled, setEnabled] = useState(procedure.enabled);
  const [steps, setSteps] = useState(procedure.steps);
  const [notificationMode, setNotificationMode] = useState(procedure.notificationMode);
  const trackingScenario =
    procedure.id === "notify_pickup" ||
    procedure.id === "notify_exception" ||
    procedure.id === "notify_attempt"
      ? procedure.id
      : null;
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const updateStep = (id: string, key: "instructions" | "template", value: string) => {
    setSteps(steps.map((step) => (step.id === id ? { ...step, [key]: value } : step)));
  };
  return (
    <div className="space-y-4">
      <form
        className="space-y-4 rounded-xl border bg-card p-4 sm:p-5"
        onSubmit={async (event) => {
          event.preventDefault();
          setSaving(true);
          setMessage("");
          try {
            await save({
              shopId,
              procedure: {
                id: procedure.id,
                enabled,
                notificationMode: trackingScenario ? notificationMode : undefined,
                steps: steps.map(({ id, instructions, template }) => ({
                  id,
                  instructions,
                  template,
                })),
              },
            });
            setMessage("Scénario enregistré.");
          } catch {
            setMessage("Impossible d’enregistrer le scénario.");
          } finally {
            setSaving(false);
          }
        }}
      >
        <h2 className="font-semibold">{procedure.label}</h2>
        <fieldset disabled={!canManage || saving} className="space-y-3">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(event) => setEnabled(event.target.checked)}
            />
            Scénario activé
          </label>
          {trackingScenario && (
            <label htmlFor={noticeModeId} className="block text-sm font-medium">
              Envoi des notifications
              <NativeSelect
                className="mt-1.5 w-full"
                id={noticeModeId}
                value={notificationMode}
                onChange={(event) =>
                  setNotificationMode(event.target.value as Procedure["notificationMode"])
                }
              >
                <NativeSelectOption value="off">Désactivé</NativeSelectOption>
                <NativeSelectOption value="review">Brouillon à valider</NativeSelectOption>
                <NativeSelectOption value="live">Envoi automatique</NativeSelectOption>
              </NativeSelect>
            </label>
          )}
          {steps.map((step) => (
            <details key={step.id} className="rounded-lg border p-3">
              <summary className="cursor-pointer text-sm font-medium">{step.label}</summary>
              <div className="mt-3 space-y-3">
                {step.confirmation && (
                  <p className="text-sm text-muted-foreground">{step.confirmation}</p>
                )}
                <label className="block text-sm font-medium">
                  Étapes et vérifications internes
                  <textarea
                    className={textArea}
                    maxLength={1500}
                    required
                    value={step.instructions}
                    onChange={(event) => updateStep(step.id, "instructions", event.target.value)}
                  />
                </label>
                <label className="block text-sm font-medium">
                  Modèle ou consigne de réponse
                  <textarea
                    className={textArea}
                    maxLength={1500}
                    required
                    value={step.template}
                    onChange={(event) => updateStep(step.id, "template", event.target.value)}
                  />
                </label>
              </div>
            </details>
          ))}
        </fieldset>
        {canManage && (
          <Button type="submit" disabled={saving}>
            Enregistrer le scénario
          </Button>
        )}
        {message && (
          <p role="status" className="text-sm">
            {message}
          </p>
        )}
      </form>
      {trackingScenario && <TrackingNoticeList shopId={shopId} scenario={trackingScenario} />}
    </div>
  );
}
