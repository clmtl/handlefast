import { useMutation, useQuery } from "convex/react";
import { useId, useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { Button } from "./ui/button";
import { NativeSelect, NativeSelectOption } from "./ui/native-select";

export function SavTicketWorkflow({ receiptId }: { receiptId: Id<"emailReceipts"> }) {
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

  return (
    <section
      id="sav-ticket-process"
      aria-label="Process SAV"
      className="scroll-mt-24 space-y-3 rounded-xl border bg-card p-4"
    >
      <h2 className="text-sm font-semibold">Process SAV</h2>
      {acceptingSuggestion && (
        <p className="text-xs text-muted-foreground">Étape proposée par l’IA</p>
      )}
      <label htmlFor={procedureSelectId} className="block text-sm">
        Scénario
        <NativeSelect
          className="mt-1 w-full"
          disabled={!canManage || saving}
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
        <>
          <label htmlFor={stepSelectId} className="block text-sm">
            Étape
            <NativeSelect
              className="mt-1 w-full"
              disabled={!canManage || saving}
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
          <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
            {step.instructions}
          </p>
          {step.confirmation && (
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={confirmation}
                disabled={!canManage || saving}
                onChange={(event) => setConfirmed(event.target.checked)}
              />
              {step.confirmation}
            </label>
          )}
          {canManage && !(acceptingSuggestion && hasSuggestedReply && !step.confirmation) && (
            <Button
              size="sm"
              variant="outline"
              disabled={
                saving || (Boolean(step.confirmation) && !confirmation && step.id !== "investigate")
              }
              onClick={async () => {
                setSaving(true);
                setNotice("");
                try {
                  await setStep({
                    receiptId,
                    procedureId: procedure.id,
                    stepId: step.id,
                    confirmed: confirmation,
                    expectedRevision: workflow?.revision ?? 0,
                    expectedProposalAt: acceptingSuggestion
                      ? (suggestedAt ?? undefined)
                      : undefined,
                  });
                  setSelection(undefined);
                  setConfirmed(undefined);
                  setNotice("Étape validée. Consulte la proposition dans le ticket.");
                } catch {
                  setNotice("Impossible d’enregistrer cette étape. Vérifie l’état du ticket.");
                } finally {
                  setSaving(false);
                }
              }}
            >
              {acceptingSuggestion ? "Valider l’étape proposée" : "Préparer le brouillon"}
            </Button>
          )}
        </>
      )}
      {notice && (
        <p role="status" className="text-xs">
          {notice}
        </p>
      )}
    </section>
  );
}
