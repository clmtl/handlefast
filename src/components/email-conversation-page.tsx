import { useAction, useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { ConvexError } from "convex/values";
import {
  ArrowDown,
  ArrowLeft,
  ChevronDown,
  CircleCheck,
  Languages,
  Mail,
  Maximize2,
  Package,
  Paperclip,
  Send,
  Sparkles,
  Store,
} from "lucide-react";
import PostalMime, { type Email } from "postal-mime";
import { useEffect, useRef, useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { AttributionBadge } from "./attribution-badge";
import { AutomaticReplyPanel } from "./automatic-replies";
import { EmailClassification } from "./email-classification";
import { HumanReviewPanel } from "./human-review-panel";
import { OrderContext } from "./order-context";
import { SavTicketStatus } from "./sav-ticket-status";
import { SavTicketWorkflow } from "./sav-ticket-workflow";
import { TicketActivity } from "./ticket-activity";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "./ui/dialog";
import { Skeleton } from "./ui/skeleton";

type Message = FunctionReturnType<typeof api.emailConversations.timeline>[number];

export function EmailConversationPage({
  receiptId,
  shopId,
  shopName,
  backLabel,
  onBack,
}: {
  receiptId: Id<"emailReceipts">;
  shopId: Id<"shops">;
  shopName?: string;
  backLabel: string;
  onBack: () => void;
}) {
  const [includeOlder, setIncludeOlder] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [resolveError, setResolveError] = useState("");
  const setStatus = useMutation(api.humanReviews.setStatus);
  const title = useRef<HTMLHeadingElement>(null);
  const replyCard = useRef<HTMLDivElement>(null);
  const messages = useQuery(api.emailConversations.timeline, { receiptId, shopId, includeOlder });
  const selected = messages?.find((message) => message.receiptId === receiptId);
  const incoming = messages?.filter((message) => message.direction === "inbound").at(-1);
  const last = messages?.at(-1);
  const reply = useQuery(
    api.humanReviews.get,
    incoming?.receiptId ? { receiptId: incoming.receiptId } : "skip",
  );
  const showDraftShortcut = Boolean(
    reply?.review?.proposal?.draftReply &&
      reply.draftLanguageMatches &&
      !reply.review.job &&
      !reply.stale &&
      !reply.stepRequiresConfirmation &&
      incoming?.ticketStatus !== "waiting_customer" &&
      incoming?.ticketStatus !== "resolved",
  );
  const showReplyShortcut = showDraftShortcut || Boolean(reply?.canManage && reply.sendTarget);
  const classificationReceiptId =
    selected?.direction === "inbound" ? receiptId : incoming?.receiptId;
  const subject =
    selected?.translation?.state === "translated" && selected.translation.subject
      ? selected.translation.subject
      : selected?.subject;

  useEffect(() => {
    title.current?.focus({ preventScroll: true });
  }, []);

  return (
    <article className="mx-auto max-w-6xl" aria-labelledby="conversation-title">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="-ml-2 mb-4 text-muted-foreground"
        onClick={onBack}
      >
        <ArrowLeft aria-hidden="true" /> {backLabel}
      </Button>
      <header className="flex flex-wrap items-start justify-between gap-4 border-b pb-5 sm:gap-6">
        <div className="min-w-0 flex-1 basis-72">
          <h1
            id="conversation-title"
            ref={title}
            tabIndex={-1}
            className="max-w-4xl break-words text-2xl font-semibold tracking-tight focus:outline-none sm:text-3xl"
          >
            {subject || "Conversation"}
          </h1>
          {incoming && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <p className="break-words text-sm text-muted-foreground">{incoming.sender}</p>
              {shopName && (
                <span className="inline-flex min-w-0 items-center gap-1.5 rounded-lg bg-muted px-2.5 py-1 text-xs font-medium">
                  <Store aria-hidden="true" className="size-3.5 shrink-0" />
                  <span className="truncate">{shopName}</span>
                </span>
              )}
              {incoming.ticketStatus && <SavTicketStatus status={incoming.ticketStatus} />}
            </div>
          )}
        </div>
        {(showReplyShortcut || incoming?.canResolve) && (
          <div className="flex flex-wrap gap-2">
            {showReplyShortcut && (
              <Button
                type="button"
                variant="secondary"
                className="bg-accent text-accent-foreground hover:bg-accent/70"
                onClick={() => {
                  replyCard.current?.scrollIntoView({ block: "start" });
                  replyCard.current?.focus({ preventScroll: true });
                }}
              >
                {showDraftShortcut ? (
                  <>
                    <Sparkles aria-hidden="true" /> Voir le brouillon IA
                  </>
                ) : (
                  <>
                    <Send aria-hidden="true" /> Répondre
                  </>
                )}
                <ArrowDown aria-hidden="true" />
              </Button>
            )}
            {incoming?.canResolve && incoming.receiptId && (
              <Button
                type="button"
                variant="outline"
                disabled={resolving}
                onClick={() => {
                  const receiptId = incoming.receiptId;
                  if (!receiptId) return;
                  setResolving(true);
                  setResolveError("");
                  void setStatus({ receiptId, status: "resolved" })
                    .then(() => title.current?.focus({ preventScroll: true }))
                    .catch((error: unknown) =>
                      setResolveError(
                        error instanceof ConvexError && error.data === "SendAlreadyStarted"
                          ? "Attends la fin de l’envoi avant de marquer le ticket comme traité."
                          : "Impossible de marquer le ticket comme traité.",
                      ),
                    )
                    .finally(() => setResolving(false));
                }}
              >
                <CircleCheck aria-hidden="true" /> Marquer comme traité
              </Button>
            )}
          </div>
        )}
        {resolveError && (
          <p role="alert" className="w-full text-sm text-destructive">
            {resolveError}
          </p>
        )}
      </header>
      {messages === undefined && (
        <div className="space-y-3 py-6" role="status" aria-label="Chargement de la conversation">
          <Skeleton className="h-10 max-w-60" />
          <Skeleton className="h-48 max-w-3xl rounded-xl" />
        </div>
      )}
      {messages?.length === 0 && (
        <p className="py-8 text-sm text-muted-foreground">
          Cette conversation n’est plus disponible.
        </p>
      )}
      {Boolean(messages?.length) && (
        <div className="grid items-start gap-6 pt-6 lg:grid-cols-[minmax(0,1fr)_17rem] xl:grid-cols-[minmax(0,1fr)_19rem]">
          <div className="min-w-0 space-y-4">
            <section aria-labelledby="conversation-messages">
              <h2 id="conversation-messages" className="mb-3 text-base font-semibold">
                Conversation
              </h2>
              {!includeOlder && (messages?.length ?? 0) >= 25 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="mb-3"
                  onClick={() => setIncludeOlder(true)}
                >
                  Afficher les messages plus anciens
                </Button>
              )}
              <ol className="space-y-3">
                {messages?.map((message) => (
                  <li key={message.id}>
                    <MessageCard
                      message={message}
                      expanded={message.id === last?.id || message.id === selected?.id}
                    />
                  </li>
                ))}
              </ol>
            </section>
            {incoming?.receiptId && (
              <div
                ref={replyCard}
                tabIndex={-1}
                className="scroll-mt-20 rounded-2xl focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <HumanReviewPanel
                  key={incoming.receiptId}
                  receiptId={incoming.receiptId}
                  value={reply}
                />
              </div>
            )}
          </div>
          {incoming?.receiptId && (
            <aside
              className="min-w-0 space-y-3 lg:sticky lg:top-24"
              aria-label="Informations sur la conversation"
            >
              <SavTicketWorkflow
                key={`workflow-${incoming.receiptId}`}
                receiptId={incoming.receiptId}
                settled={
                  incoming.ticketStatus === "resolved" ||
                  incoming.ticketStatus === "waiting_customer"
                }
              />
              {classificationReceiptId && (
                <EmailClassification
                  key={`classification-${classificationReceiptId}`}
                  receiptId={classificationReceiptId}
                />
              )}
              <Dialog>
                <DialogTrigger asChild>
                  <Button variant="outline" type="button" className="h-11 w-full justify-start">
                    <Package className="text-muted-foreground" aria-hidden="true" />
                    Commande et suivi
                    <Maximize2 className="ml-auto text-muted-foreground" aria-hidden="true" />
                  </Button>
                </DialogTrigger>
                <DialogContent
                  aria-describedby={undefined}
                  className="flex max-h-[85dvh] flex-col overflow-hidden p-0 sm:max-w-3xl"
                >
                  <DialogHeader className="border-b px-5 py-5 pr-12">
                    <DialogTitle>Commande et suivi</DialogTitle>
                  </DialogHeader>
                  <div className="min-h-0 overflow-y-auto overscroll-contain px-4 pb-5 sm:px-5">
                    <OrderContext receiptId={incoming.receiptId} refreshOnOpen={false} />
                  </div>
                </DialogContent>
              </Dialog>
              <AutomaticReplyPanel receiptId={incoming.receiptId} showSent={false} />
              <TicketActivity receiptId={incoming.receiptId} />
            </aside>
          )}
        </div>
      )}
    </article>
  );
}

function MessageCard({ message, expanded }: { message: Message; expanded: boolean }) {
  const [open, setOpen] = useState(expanded);
  const translate = useAction(api.emailTranslation.translate);
  const card = useRef<HTMLElement>(null);
  const [showOriginal, setShowOriginal] = useState(false);
  const [showDownloads, setShowDownloads] = useState(false);
  const state = message.translation?.state;
  const retryAt = message.translation?.state === "pending" ? message.translation.retryAt : 0;
  useEffect(() => {
    const node = card.current;
    if (!node || !open || state === "original" || state === "translated") return;
    if (retryAt > Date.now()) return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void translate({ id: message.id }).catch(() => undefined);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [message.id, open, retryAt, state, translate]);
  const translated = message.translation?.state === "translated" ? message.translation : null;
  const outbound = message.direction === "outbound";
  const Icon = outbound ? Send : Mail;
  return (
    <article
      ref={card}
      className={`overflow-hidden rounded-xl border ${outbound ? "bg-muted/35" : "bg-card"}`}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-muted/40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:px-5"
      >
        <span
          className={`grid size-9 shrink-0 place-items-center rounded-lg ${outbound ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground"}`}
        >
          <Icon aria-hidden="true" className="size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{message.sender}</span>
          <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            {outbound ? "Envoyé" : "Reçu"}
            {message.actor && <AttributionBadge actor={message.actor} kind="reply" />}
            {message.generatedDraft && <AttributionBadge actor={{ type: "ai" }} kind="generated" />}
          </span>
        </span>
        <time
          className="shrink-0 text-xs text-muted-foreground"
          dateTime={new Date(message.date).toISOString()}
        >
          {new Date(message.date).toLocaleString("fr-FR", {
            day: "numeric",
            month: "short",
            hour: "2-digit",
            minute: "2-digit",
          })}
        </time>
        <ChevronDown
          aria-hidden="true"
          className={`size-4 shrink-0 text-muted-foreground ${open ? "rotate-180" : ""}`}
        />
      </button>
      {open && (
        <div className="border-t border-border/70 px-4 py-4 sm:px-5 sm:py-5">
          {translated && (
            <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              <Languages aria-hidden="true" className="size-3.5 text-muted-foreground" />
              <span className="font-medium text-muted-foreground">
                {showOriginal ? "Texte original" : "Traduit en français par l’IA"}
              </span>
              <button
                type="button"
                className="text-primary underline"
                onClick={() => setShowOriginal(!showOriginal)}
              >
                {showOriginal ? "Afficher la traduction" : "Afficher l’original"}
              </button>
            </div>
          )}
          {translated?.subject && (
            <p className="mt-3 break-words text-sm font-medium">
              {showOriginal ? message.subject : translated.subject}
            </p>
          )}
          <p className="max-w-[75ch] whitespace-pre-wrap [overflow-wrap:anywhere] text-[15px] leading-7">
            {(!showOriginal && translated?.text) || message.text || "Aucun contenu texte."}
          </p>
          {message.receiptId && (
            <details
              className="mt-4 text-xs text-muted-foreground"
              onToggle={(event) => setShowDownloads(event.currentTarget.open)}
            >
              <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded-md border bg-background px-2.5 py-1.5 hover:bg-muted [&::-webkit-details-marker]:hidden">
                <Paperclip className="size-3.5" aria-hidden="true" />
                {message.attachmentCount > 0
                  ? `Pièces jointes (${message.attachmentCount})`
                  : "Fichier email"}
              </summary>
              {showDownloads && (
                <Downloads
                  receiptId={message.receiptId}
                  hasAttachments={message.attachmentCount > 0}
                />
              )}
            </details>
          )}
        </div>
      )}
    </article>
  );
}

function Downloads({
  receiptId,
  hasAttachments,
}: {
  receiptId: Id<"emailReceipts">;
  hasAttachments: boolean;
}) {
  const download = useAction(api.emailInbox.download);
  const [url, setUrl] = useState("");
  const [attachments, setAttachments] = useState<
    { id: string; file: Email["attachments"][number] }[]
  >([]);
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const signed = await download({ receiptId });
        if (controller.signal.aborted) return;
        setUrl(signed);
        if (!hasAttachments) return;
        const response = await fetch(signed, { signal: controller.signal });
        if (!response.ok) throw new Error("Unavailable");
        const parsed = await PostalMime.parse(await response.arrayBuffer(), {
          attachmentEncoding: "arraybuffer",
          maxHeadersSize: 128 * 1024,
          maxNestingDepth: 32,
        });
        if (!controller.signal.aborted)
          setAttachments(parsed.attachments.map((file) => ({ id: crypto.randomUUID(), file })));
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
    })();
    return () => controller.abort();
  }, [download, hasAttachments, receiptId]);
  return (
    <div className="mt-2 flex flex-wrap gap-3">
      {url && (
        <a className="underline" href={url} download="email.eml" target="_blank" rel="noreferrer">
          Télécharger l’email (.eml)
        </a>
      )}
      {attachments.map(({ id, file }, index) => (
        <button
          key={id}
          type="button"
          className="break-all underline"
          onClick={() => saveAttachment(file, index)}
        >
          {file.filename ?? `Pièce jointe ${index + 1}`}
        </button>
      ))}
      {error && <p role="alert">Téléchargement indisponible.</p>}
      {!url && !error && <p role="status">Chargement…</p>}
    </div>
  );
}

function saveAttachment(attachment: Email["attachments"][number], index: number) {
  const content = attachment.content;
  const url = URL.createObjectURL(
    new Blob([content instanceof Uint8Array ? new Uint8Array(content).buffer : content], {
      type: "application/octet-stream",
    }),
  );
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = Array.from(attachment.filename ?? `piece-jointe-${index + 1}`, (char) =>
    char.charCodeAt(0) < 32 || char === "/" || char === "\\" ? "_" : char,
  ).join("");
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
