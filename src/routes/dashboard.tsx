import { createFileRoute, Link, useNavigate, useRouter } from "@tanstack/react-router";
import { useMutation, useQuery } from "convex/react";
import {
  Banknote,
  Bot,
  ChartColumn,
  ChevronRight,
  FileSearch,
  Inbox,
  ListChecks,
  LogOut,
  Mail,
  PackageOpen,
  PackageSearch,
  Plus,
  Settings2,
  ShoppingBag,
  Store,
  Truck,
  UsersRound,
  Zap,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { LoadingScreen, RequireAuth } from "@/components/auth-layout";
import { AutomaticReplySettings } from "@/components/automatic-replies";
import { AutomationDashboard } from "@/components/automation-dashboard";
import { Claims } from "@/components/claims";
import { DecisionBoard } from "@/components/decision-board";
import { DeliveryMonitoring } from "@/components/delivery-monitoring";
import { EmailConversationPage } from "@/components/email-conversation-page";
import { EmailTriageInbox, type InboxView } from "@/components/email-triage-inbox";
import { InboundEmailSettings } from "@/components/inbound-email-settings";
import { OrderInquiries } from "@/components/order-inquiries";
import { Refunds } from "@/components/refunds";
import { ReturnParcels } from "@/components/return-parcels";
import { ShopifyGuidedConnect } from "@/components/shopify-guided-connect";
import { ShopifySettings } from "@/components/shopify-settings";
import { TeamSettings } from "@/components/team-settings";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { authClient } from "@/lib/auth-client";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";

const sections = {
  decisions: { label: "À valider", icon: ListChecks },
  identification: { label: "Commandes à identifier", icon: FileSearch },
  claims: { label: "Réclamations produits", icon: PackageSearch },
  returns: { label: "Retours en cours", icon: PackageOpen },
  refunds: { label: "Remboursements à effectuer", icon: Banknote },
  inbox: { label: "Tickets SAV", icon: Inbox },
  team: { label: "Équipe", icon: UsersRound },
  playbook: { label: "Paramètres SAV", icon: Settings2 },
  automation: { label: "Suivi de l’automatisation", icon: ChartColumn },
  deliveries: { label: "Retards de livraison", icon: Truck },
  shopify: { label: "Shopify et suivi", icon: ShoppingBag },
} as const;
type Section = keyof typeof sections;
const groups: { label: string; items: Section[] }[] = [
  {
    label: "Espace de travail",
    items: ["inbox", "decisions", "identification", "claims", "returns", "refunds"],
  },
  { label: "Automatisations", items: ["automation", "deliveries"] },
  { label: "Paramètres", items: ["playbook", "team"] },
  { label: "Connexions", items: ["shopify"] },
];
const inboxViews: InboxView[] = ["open", "waiting_customer", "resolved", "all", "review", "other"];
const savSettings = {
  receiving: { label: "Réception email", icon: Mail },
  sending: { label: "Réponses automatiques", icon: Bot },
} as const;
type SavSettingsView = keyof typeof savSettings;
const roles = {
  owner: "Propriétaire",
  admin: "Administrateur",
  agent: "Agent",
  viewer: "Lecture seule",
};

export const Route = createFileRoute("/dashboard")({
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    view?: Section;
    shop?: string;
    inboxShop?: string;
    ticketShop?: string;
    review?: InboxView;
    settings?: SavSettingsView;
    email?: Id<"emailReceipts">;
  } => ({
    view:
      search.view === "reviews"
        ? "inbox"
        : search.view === "email" || search.view === "replies"
          ? "playbook"
          : typeof search.view === "string" && Object.hasOwn(sections, search.view)
            ? (search.view as Section)
            : undefined,
    shop: typeof search.shop === "string" ? search.shop : undefined,
    inboxShop:
      typeof search.inboxShop === "string" && /^(?:all|[a-z0-9]{32})$/.test(search.inboxShop)
        ? search.inboxShop
        : undefined,
    ticketShop:
      typeof search.ticketShop === "string" && /^[a-z0-9]{32}$/.test(search.ticketShop)
        ? search.ticketShop
        : undefined,
    review:
      search.review === "in_progress" ? "open" : inboxViews.find((view) => search.review === view),
    settings:
      search.view === "email"
        ? "receiving"
        : search.view === "replies"
          ? "sending"
          : typeof search.settings === "string" && Object.hasOwn(savSettings, search.settings)
            ? (search.settings as SavSettingsView)
            : undefined,
    email:
      typeof search.email === "string" && /^[a-z0-9]{32}$/.test(search.email)
        ? (search.email as Id<"emailReceipts">)
        : undefined,
  }),
  component: () => (
    <RequireAuth>
      <Dashboard />
    </RequireAuth>
  ),
});

function Dashboard() {
  const viewer = useQuery(api.viewer.me);
  const selectOrganization = useMutation(api.team.selectOrganization);
  const [workspaceError, setWorkspaceError] = useState("");
  const navigate = useNavigate({ from: Route.fullPath });
  const router = useRouter();
  const search = Route.useSearch();
  const section = search.view ?? "inbox";
  const lastOpener = useRef<HTMLElement | null>(null);
  const wasReading = useRef(false);
  const openedHere = useRef<Id<"emailReceipts"> | null>(null);
  useEffect(() => {
    if (!search.email && wasReading.current) {
      lastOpener.current?.focus({ preventScroll: true });
      openedHere.current = null;
    }
    wasReading.current = Boolean(search.email);
  }, [search.email]);

  function openEmail(email: Id<"emailReceipts">, ticketShop?: Id<"shops">) {
    openedHere.current = email;
    lastOpener.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    void navigate({ search: (previous) => ({ ...previous, email, ticketShop }) });
  }

  function closeEmail() {
    if (openedHere.current === search.email && router.history.canGoBack()) router.history.back();
    else
      void navigate({
        search: (previous) => ({ ...previous, email: undefined, ticketShop: undefined }),
        replace: true,
      });
  }

  useEffect(() => {
    if (viewer && (!viewer.hasCompletedOnboarding || viewer.hasPendingInvitation))
      void navigate({ to: "/onboarding", replace: true });
  }, [viewer, navigate]);

  if (!viewer?.hasCompletedOnboarding || viewer.hasPendingInvitation)
    return <LoadingScreen label="Chargement de ton espace…" />;
  const shop = viewer.shops.find((item) => item._id === search.shop) ?? viewer.shops[0];
  const ticketShop = viewer.shops.find((item) => item._id === search.ticketShop) ?? shop;
  const inboxShopId =
    search.inboxShop === "all"
      ? undefined
      : (viewer.shops.find((item) => item._id === search.inboxShop) ?? shop)?._id;
  const profile = viewer.profile;
  const organizationId = viewer.activeOrganizationId;
  const membership = viewer.memberships.find((member) => member.organizationId === organizationId);
  const role = membership?.role;
  const displayName = membership?.displayName || profile?.name || profile?.email;

  return (
    <SidebarProvider
      className="hf-dashboard"
      style={{ "--sidebar-width": "15.5rem" } as React.CSSProperties}
    >
      <DashboardSidebar
        section={section}
        shop={search.shop}
        shopId={section === "inbox" ? inboxShopId : shop?._id}
        organizationId={section === "inbox" ? organizationId : undefined}
        inboxShop={search.inboxShop}
      />
      <SidebarInset className="min-w-0 bg-background">
        <header className="sticky top-0 z-20 flex h-16 items-center justify-between gap-3 border-b bg-card px-4 sm:px-7">
          <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
            <SidebarTrigger aria-label="Afficher ou replier la navigation" />
            <span className="h-5 w-px bg-border" aria-hidden="true" />
            <div className="flex min-w-0 items-center gap-2 text-sm">
              <span className="hidden whitespace-nowrap text-muted-foreground sm:inline">
                Espace SAV
              </span>
              <ChevronRight
                className="hidden size-3.5 text-muted-foreground sm:block"
                aria-hidden="true"
              />
              <span className="truncate font-medium">{sections[section].label}</span>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2 sm:gap-3">
            {viewer.organizations.length > 1 && (
              <NativeSelect
                aria-label="Espace actif"
                value={organizationId}
                className="max-w-32 sm:max-w-48"
                onChange={async (event) => {
                  const active = viewer.organizations.find(
                    (item) => item._id === event.target.value,
                  );
                  if (!active) return;
                  setWorkspaceError("");
                  try {
                    await selectOrganization({ organizationId: active._id });
                    await navigate({
                      search: {
                        view: search.view,
                        settings: search.settings,
                        review: search.review,
                      },
                    });
                  } catch {
                    setWorkspaceError("Impossible de changer d’espace.");
                  }
                }}
              >
                {viewer.organizations.map((item) => (
                  <NativeSelectOption key={item._id} value={item._id}>
                    {item.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
            {shop &&
              section !== "inbox" &&
              section !== "identification" &&
              section !== "claims" &&
              section !== "automation" &&
              section !== "returns" &&
              section !== "refunds" &&
              section !== "decisions" &&
              (viewer.shops.length > 1 ? (
                <NativeSelect
                  aria-label="Boutique active"
                  value={shop._id}
                  className="max-w-32 sm:max-w-48"
                  onChange={(event) =>
                    void navigate({
                      search: {
                        ...search,
                        shop: event.target.value,
                        email: undefined,
                        ticketShop: undefined,
                      },
                    })
                  }
                >
                  {viewer.shops.map((item) => (
                    <NativeSelectOption key={item._id} value={item._id}>
                      {item.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              ) : (
                <span className="hidden max-w-48 items-center gap-2 truncate rounded-lg border px-3 py-1.5 text-sm font-medium sm:flex">
                  <Store className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">{shop.name}</span>
                </span>
              ))}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="rounded-full bg-primary/10 text-primary hover:bg-primary/15"
                  aria-label="Menu du compte"
                >
                  {(displayName || "H").slice(0, 1).toUpperCase()}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-48">
                <div className="px-2 py-1.5">
                  <p className="text-sm font-medium">{displayName || "Mon compte"}</p>
                  {role && <p className="text-xs text-muted-foreground">{roles[role]}</p>}
                </div>
                <DropdownMenuItem onSelect={() => void signOut()}>
                  <LogOut /> Se déconnecter
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>
        <div className="mx-auto w-full max-w-[1460px] px-4 py-7 sm:px-7 lg:px-9 lg:py-9">
          {organizationId && <GmailWarnings organizationId={organizationId} />}
          {workspaceError && (
            <p role="alert" className="mb-3 text-sm text-destructive">
              {workspaceError}
            </p>
          )}
          {ticketShop && search.email && (
            <EmailConversationPage
              key={search.email}
              receiptId={search.email}
              shopId={ticketShop._id}
              shopName={
                section === "inbox" || section === "automation" ? ticketShop.name : undefined
              }
              backLabel={section === "inbox" ? "Retour aux tickets" : "Retour"}
              onBack={closeEmail}
            />
          )}
          <div hidden={Boolean(ticketShop && search.email)}>
            <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
              <h1 className="text-2xl font-semibold tracking-tight sm:text-[2rem]">
                {sections[section].label}
              </h1>
              {section === "shopify" &&
                shop &&
                organizationId &&
                (role === "owner" || role === "admin") && (
                  <ImportShop organizationId={organizationId} />
                )}
            </div>
            {section === "automation" && organizationId ? (
              <AutomationDashboard
                key={organizationId}
                organizationId={organizationId}
                shops={viewer.shops}
                settings={viewer.shopSettings}
                openEmail={openEmail}
                canReview={Boolean(role && role !== "viewer")}
              />
            ) : section === "team" && organizationId ? (
              <TeamSettings key={organizationId} organizationId={organizationId} />
            ) : section === "identification" && organizationId ? (
              <OrderInquiries
                key={organizationId}
                organizationId={organizationId}
                openEmail={openEmail}
              />
            ) : section === "decisions" && organizationId ? (
              <DecisionBoard
                key={organizationId}
                organizationId={organizationId}
                openEmail={openEmail}
              />
            ) : section === "claims" && organizationId ? (
              <Claims key={organizationId} organizationId={organizationId} openEmail={openEmail} />
            ) : section === "returns" && organizationId ? (
              <ReturnParcels
                key={organizationId}
                organizationId={organizationId}
                openEmail={openEmail}
              />
            ) : section === "refunds" && organizationId ? (
              <Refunds key={organizationId} organizationId={organizationId} openEmail={openEmail} />
            ) : section === "inbox" && organizationId && shop ? (
              <EmailTriageInbox
                key={organizationId}
                shopId={inboxShopId}
                shops={viewer.shops}
                organizationId={organizationId}
                canCorrect={Boolean(role && role !== "viewer")}
                view={search.review ?? "open"}
                onViewChange={(review) =>
                  void navigate({ search: (previous) => ({ ...previous, review }) })
                }
                onShopChange={(inboxShop) =>
                  void navigate({ search: (previous) => ({ ...previous, inboxShop }) })
                }
                openEmail={openEmail}
              />
            ) : shop &&
              section !== "identification" &&
              section !== "claims" &&
              section !== "returns" &&
              section !== "refunds" &&
              section !== "decisions" &&
              section !== "automation" &&
              section !== "inbox" &&
              section !== "team" ? (
              <DashboardView
                key={`${shop._id}:${section}`}
                shopId={shop._id}
                section={section}
                settings={search.settings}
                onSettingsViewChange={(settings) =>
                  void navigate({ search: (previous) => ({ ...previous, settings }) })
                }
                openEmail={openEmail}
              />
            ) : (
              <Card className="max-w-2xl">
                <CardHeader>
                  <span className="mb-2 grid size-11 place-items-center rounded-xl bg-accent text-primary">
                    <ShoppingBag aria-hidden="true" />
                  </span>
                  <h2 className="text-lg font-semibold">Importer une boutique Shopify</h2>
                </CardHeader>
                <CardContent>
                  {organizationId && (role === "owner" || role === "admin") ? (
                    <ShopifyGuidedConnect key={organizationId} organizationId={organizationId} />
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      Le propriétaire peut connecter une boutique pour commencer.
                    </p>
                  )}
                </CardContent>
              </Card>
            )}
          </div>
        </div>
      </SidebarInset>
    </SidebarProvider>
  );
}

function ImportShop({ organizationId }: { organizationId: Id<"organizations"> }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>
        <Plus /> Importer une boutique
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Importer une boutique Shopify</DialogTitle>
            <DialogDescription>
              La boutique apparaîtra après la confirmation dans Shopify.
            </DialogDescription>
          </DialogHeader>
          <ShopifyGuidedConnect key={organizationId} organizationId={organizationId} />
        </DialogContent>
      </Dialog>
    </>
  );
}

function DashboardSidebar({
  section,
  shop,
  shopId,
  organizationId,
  inboxShop,
}: {
  section: Section;
  shop?: string;
  shopId?: Id<"shops">;
  organizationId?: Id<"organizations">;
  inboxShop?: string;
}) {
  const { setOpenMobile } = useSidebar();
  const [asOf] = useState(Date.now);
  const counts = useQuery(
    api.humanReviews.overview,
    shopId
      ? { shopId, asOf, ticketsOnly: true }
      : organizationId
        ? { organizationId, asOf, ticketsOnly: true }
        : "skip",
  );
  return (
    <Sidebar collapsible="icon" aria-label="Navigation principale">
      <SidebarHeader className="h-16 justify-center border-b border-sidebar-border px-3 group-data-[collapsible=icon]:px-2">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              asChild
              size="lg"
              tooltip="HandleFast"
              className="gap-2.5 hover:bg-transparent"
            >
              <Link
                to="/dashboard"
                search={{ shop, inboxShop }}
                onClick={() => setOpenMobile(false)}
              >
                <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary text-primary-foreground">
                  <Zap className="size-4 fill-current" aria-hidden="true" />
                </span>
                <span className="truncate text-base font-semibold tracking-tight text-foreground">
                  HandleFast
                </span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent className="gap-4 px-2 py-5 group-data-[collapsible=icon]:px-0">
        {groups.map((group) => (
          <SidebarGroup key={group.label} className="py-0">
            <SidebarGroupLabel className="text-[11px] font-semibold tracking-wide text-muted-foreground">
              {group.label}
            </SidebarGroupLabel>
            <SidebarMenu className="gap-1">
              {group.items.map((view) => {
                const { icon: Icon, label } = sections[view];
                return (
                  <SidebarMenuItem key={view}>
                    <SidebarMenuButton
                      asChild
                      isActive={view === section}
                      tooltip={label}
                      className="h-9 gap-2.5 rounded-lg data-[active=true]:bg-sidebar-accent data-[active=true]:text-primary"
                    >
                      <Link
                        to="/dashboard"
                        search={{ view, shop, inboxShop }}
                        aria-current={view === section ? "page" : undefined}
                        onClick={() => setOpenMobile(false)}
                      >
                        <Icon aria-hidden="true" />
                        <span>{label}</span>
                      </Link>
                    </SidebarMenuButton>
                    {view === "inbox" && Boolean(counts?.open) && (
                      <SidebarMenuBadge className="text-primary">
                        {counts?.open}
                        {counts?.openMore ? "+" : ""}
                      </SidebarMenuBadge>
                    )}
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          </SidebarGroup>
        ))}
      </SidebarContent>
      <SidebarFooter className="border-t border-sidebar-border p-3 group-data-[collapsible=icon]:p-2">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton tooltip="Se déconnecter" onClick={() => void signOut()}>
              <LogOut aria-hidden="true" />
              <span>Se déconnecter</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}

function DashboardView({
  section,
  shopId,
  settings,
  onSettingsViewChange,
  openEmail,
}: {
  section: Exclude<
    Section,
    | "inbox"
    | "decisions"
    | "team"
    | "identification"
    | "claims"
    | "refunds"
    | "returns"
    | "automation"
  >;
  shopId: Id<"shops">;
  settings?: SavSettingsView;
  onSettingsViewChange: (settings: SavSettingsView) => void;
  openEmail: (id: Id<"emailReceipts">) => void;
}) {
  switch (section) {
    case "playbook":
      return (
        <Tabs
          value={settings ?? "receiving"}
          onValueChange={(value) => onSettingsViewChange(value as SavSettingsView)}
          className="gap-5"
        >
          <TabsList
            aria-label="Paramètres SAV"
            className="h-auto max-w-full flex-wrap justify-start gap-1"
          >
            {Object.entries(savSettings).map(([value, { label, icon: Icon }]) => (
              <TabsTrigger key={value} value={value} className="min-h-9 flex-initial px-3">
                <Icon aria-hidden="true" />
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value="receiving">
            <InboundEmailSettings shopId={shopId} openEmail={openEmail} />
          </TabsContent>
          <TabsContent value="sending">
            <AutomaticReplySettings shopId={shopId} />
          </TabsContent>
        </Tabs>
      );
    case "deliveries":
      return <DeliveryMonitoring shopId={shopId} />;
    case "shopify":
      return <ShopifySettings shopId={shopId} />;
  }
}

async function signOut() {
  await authClient.signOut();
  window.location.assign("/sign-in");
}

function GmailWarnings({ organizationId }: { organizationId: Id<"organizations"> }) {
  const health = useQuery(api.gmailConnections.health, { organizationId });
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const problems = health?.filter((row) => row.problem || now - row.since > 300_000);
  if (!problems?.length) return null;
  return (
    <div
      role="alert"
      className="mb-4 rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm"
    >
      <strong>Gmail à vérifier</strong>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {problems.map((row) => (
          <Link
            className="underline"
            key={row.shopId}
            to="/dashboard"
            search={{ view: "playbook", settings: "receiving", shop: row.shopId }}
          >
            {row.name} ·{" "}
            {row.problem === "paused"
              ? "réception en pause"
              : row.problem === "authorization"
                ? "reconnexion requise"
                : row.problem
                  ? "erreur de connexion ou d’envoi"
                  : "synchronisation en retard"}
          </Link>
        ))}
      </div>
    </div>
  );
}
