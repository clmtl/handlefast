import { useMutation, useQuery } from "convex/react";
import { Check, ChevronDown, ListChecks } from "lucide-react";
import { useId, useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { Button } from "./ui/button";
import { NativeSelect, NativeSelectOption } from "./ui/native-select";

export function SavTicketWorkflow({
  receiptId,
  settled = false,
}: {
  receiptId: Id<"emailReceipts">;
  settled?: boolean;
}) {
  const procedureSelectId = useId();
  const stepSelectId = useId();
  const value = useQuery(api.savPlaybook.forTicket, { receiptId });
  const setStep = useMutation(api.savPlaybook.setStep);
  const [selection, setSelection] = useState<{ procedureId: string; stepId: string }>();
  const [confirmed, setConfirmed] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  if (!value) return null;
  const {
    workflow,
    procedures,
    suggestedId,
    suggestedStepId,
    suggestedAt,
    hasSuggestedReply,
    canManage,
  } = value;
  const proposedStep = Boolean(
    suggestedId &&
      suggestedStepId &&
      (!workflow ||
        workflow.procedureId !== suggestedId ||
        workflow.stepId !== suggestedStepId ||
        workflow.receiptId !== receiptId),
  );
  const procedureId =
    selection?.procedureId ??
    (proposedStep ? suggestedId : workflow?.procedureId) ??
    suggestedId ??
    "";
  const procedure = procedures.find((item) => item.id === procedureId);
  const stepId =
    selection?.stepId ??
    (proposedStep ? suggestedStepId : workflow?.stepId) ??
    procedure?.steps[0]?.id;
  const step = procedure?.steps.find((item) => item.id === stepId) ?? procedure?.steps[0];
  const acceptingSuggestion = Boolean(
    !selection &&
      proposedStep &&
      procedure?.id === suggestedId &&
      step?.id === suggestedStepId &&
      suggestedAt !== null,
  );
  const confirmation = confirmed ?? Boolean(workflow?.confirmed && !selection && !proposedStep);
  const change = (next: { procedureId: string; stepId: string }) => {
    setSelection(next);
    setConfirmed(false);
    setNotice("");
  };

  const requiresConfirmation = Boolean(step?.confirmation && step.id !== "investigate");
  const showValidation =
    canManage &&
    Boolean(
      step &&
        (selection ||
          confirmed !== undefined ||
          (acceptingSuggestion && (!hasSuggestedReply || step.confirmation))),
    );

  async function validateStep() {
    if (!procedure || !step) return;
    setSaving(true);
    setNotice("");
    try {
      await setStep({
        receiptId,
        procedureId: procedure.id,
        stepId: step.id,
        confirmed: confirmation,
        expectedRevision: workflow?.revision ?? 0,
        expectedProposalAt: acceptingSuggestion ? (suggestedAt ?? undefined) : undefined,
      });
      setSelection(undefined);
      setConfirmed(undefined);
      setNotice("Étape validée.");
    } catch {
      setNotice("Impossible d’enregistrer cette étape. Vérifie l’état du ticket.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      id="sav-ticket-process"
      aria-label={settled ? "Étape SAV" : "Prochaine étape SAV"}
      className="scroll-mt-24 space-y-3 rounded-xl border bg-card p-4"
    >
      <div className="flex items-center gap-2">
        <ListChecks className="size-4 text-primary" aria-hidden="true" />
        <h2 className="text-sm font-semibold">{settled ? "Étape SAV" : "Prochaine étape"}</h2>
      </div>
      {procedure && step ? (
        <div className="rounded-lg bg-accent/65 px-3 py-3">
          <p className="break-words text-xs font-medium text-accent-foreground">
            {procedure.label}
          </p>
          <p className="mt-1 break-words text-sm font-semibold">{step.label}</p>
          <p className="mt-2 whitespace-pre-wrap break-words text-xs leading-5 text-muted-foreground">
            {step.instructions}
          </p>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">Aucune étape proposée pour l’instant.</p>
      )}
      {step?.confirmation && canManage && (
        <label className="flex items-start gap-2 text-sm leading-5">
          <input
            type="checkbox"
            className="mt-1 accent-primary"
            checked={confirmation}
            disabled={saving}
            onChange={(event) => setConfirmed(event.target.checked)}
          />
          {step.confirmation}
        </label>
      )}
      {showValidation && (
        <Button
          size="sm"
          variant="outline"
          disabled={saving || (requiresConfirmation && !confirmation)}
          onClick={() => void validateStep()}
        >
          <Check aria-hidden="true" />{" "}
          {requiresConfirmation ? "Valider l’action" : "Valider l’étape"}
        </Button>
      )}
      {canManage && (
        <details className="group border-t pt-3">
          <summary className="flex cursor-pointer list-none items-center gap-2 text-xs font-medium text-muted-foreground [&::-webkit-details-marker]:hidden">
            <ChevronDown className="size-3.5 group-open:rotate-180" aria-hidden="true" />
            Modifier le scénario ou l’étape
          </summary>
          <div className="mt-3 space-y-2">
            <label htmlFor={procedureSelectId} className="block text-xs">
              Scénario
              <NativeSelect
                className="mt-1 w-full"
                disabled={saving}
                id={procedureSelectId}
                value={procedure?.id ?? ""}
                onChange={(event) => change({ procedureId: event.target.value, stepId: "" })}
              >
                <NativeSelectOption value="">Choisir un scénario</NativeSelectOption>
                {[...new Set(procedures.map((item) => item.group))].map((group) => (
                  <optgroup key={group} label={group}>
                    {procedures
                      .filter((item) => item.group === group)
                      .map((item) => (
                        <NativeSelectOption key={item.id} value={item.id}>
                          {item.label}
                        </NativeSelectOption>
                      ))}
                  </optgroup>
                ))}
              </NativeSelect>
            </label>
            {procedure && step && (
              <label htmlFor={stepSelectId} className="block text-xs">
                Étape
                <NativeSelect
                  className="mt-1 w-full"
                  disabled={saving}
                  id={stepSelectId}
                  value={step.id}
                  onChange={(event) =>
                    change({ procedureId: procedure.id, stepId: event.target.value })
                  }
                >
                  {procedure.steps.map((item) => (
                    <NativeSelectOption key={item.id} value={item.id}>
                      {item.label}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </label>
            )}
          </div>
        </details>
      )}
      {notice && (
        <p role="status" className="text-xs">
          {notice}
        </p>
      )}
    </section>
  );
}
