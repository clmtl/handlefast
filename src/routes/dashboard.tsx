import { createFileRoute, Link, useNavigate, useRouter } from "@tanstack/react-router";
import { useMutation, useQuery } from "convex/react";
import {
  ArrowUpRight,
  Bot,
  ChevronRight,
  CircleCheck,
  Clock3,
  Inbox,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Mail,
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
import { DeliveryMonitoring } from "@/components/delivery-monitoring";
import { EmailConversationPage } from "@/components/email-conversation-page";
import { EmailTriageInbox, type InboxView } from "@/components/email-triage-inbox";
import { InboundEmailSettings } from "@/components/inbound-email-settings";
import { SavPlaybookSettings } from "@/components/sav-playbook-settings";
import { ShopifyGuidedConnect } from "@/components/shopify-guided-connect";
import { ShopifySettings } from "@/components/shopify-settings";
import { TeamSettings } from "@/components/team-settings";
import { Badge } from "@/components/ui/badge";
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
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { authClient } from "@/lib/auth-client";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";

const sections = {
  overview: { label: "Vue d’ensemble", icon: LayoutDashboard },
  inbox: { label: "Tickets SAV", icon: Inbox },
  team: { label: "Équipe", icon: UsersRound },
  playbook: { label: "Paramètres SAV", icon: Settings2 },
  deliveries: { label: "Retards de livraison", icon: Truck },
  shopify: { label: "Shopify et suivi", icon: ShoppingBag },
} as const;
type Section = keyof typeof sections;
const groups: { label: string; items: Section[] }[] = [
  { label: "Espace de travail", items: ["overview", "inbox"] },
  { label: "Automatisations", items: ["deliveries"] },
  { label: "Paramètres", items: ["playbook", "team"] },
  { label: "Connexions", items: ["shopify"] },
];
const inboxViews: InboxView[] = [
  "open",
  "in_progress",
  "waiting_customer",
  "resolved",
  "all",
  "review",
  "other",
];
const savSettings = {
  process: { label: "Process et modèles", icon: ListChecks },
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
    review: inboxViews.find((view) => search.review === view),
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
  const section = search.view ?? "overview";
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
              shopName={section === "inbox" ? ticketShop.name : undefined}
              backLabel={section === "inbox" ? "Retour aux tickets" : "Retour"}
              onBack={closeEmail}
            />
          )}
          <div hidden={Boolean(ticketShop && search.email)}>
            <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
              <div>
                <h1 className="text-2xl font-semibold tracking-tight sm:text-[2rem]">
                  {sections[section].label}
                </h1>
                {section === "overview" && (
                  <p className="mt-1 text-sm text-muted-foreground">
                    {shop?.name ??
                      viewer.organizations.find((item) => item._id === organizationId)?.name}
                  </p>
                )}
              </div>
              {section === "shopify" &&
                shop &&
                organizationId &&
                (role === "owner" || role === "admin") && (
                  <ImportShop organizationId={organizationId} />
                )}
            </div>
            {section === "team" && organizationId ? (
              <TeamSettings key={organizationId} organizationId={organizationId} />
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
            ) : shop ? (
              <DashboardView
                key={`${shop._id}:${section}`}
                shopId={shop._id}
                section={section}
                shop={search.shop}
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
              <Link to="/dashboard" search={{ shop }} onClick={() => setOpenMobile(false)}>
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
                        search={{ view: view === "overview" ? undefined : view, shop, inboxShop }}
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
  shop,
  settings,
  onSettingsViewChange,
  openEmail,
}: {
  section: Section;
  shopId: Id<"shops">;
  shop?: string;
  settings?: SavSettingsView;
  onSettingsViewChange: (settings: SavSettingsView) => void;
  openEmail: (id: Id<"emailReceipts">) => void;
}) {
  switch (section) {
    case "playbook":
      return (
        <Tabs
          value={settings ?? "process"}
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
          <TabsContent value="process">
            <SavPlaybookSettings shopId={shopId} />
          </TabsContent>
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
    default:
      return <Overview shopId={shopId} shop={shop} openEmail={openEmail} />;
  }
}

function Overview({
  shopId,
  shop,
  openEmail,
}: {
  shopId: Id<"shops">;
  shop?: string;
  openEmail: (id: Id<"emailReceipts">) => void;
}) {
  const [asOf] = useState(Date.now);
  const counts = useQuery(api.humanReviews.overview, { shopId, asOf, ticketsOnly: true });
  const inbox = useQuery(api.emailTriage.list, {
    shopId,
    bucket: "sav",
    ticketsOnly: true,
    asOf,
    paginationOpts: { numItems: 5, cursor: null },
  });
  const mail = useQuery(api.emailInbox.connection, { shopId });
  const commerce = useQuery(api.shopifyConnection.status, { shopId });
  const reply = useQuery(api.automaticReplySettings.get, { shopId });
  const delivery = useQuery(api.deliveryMonitoring.get, { shopId });
  const emailStatus = mail
    ? mail.enabled
      ? mail.verified
        ? "Vérifiée"
        : "À vérifier"
      : mail.address
        ? "En pause"
        : "À connecter"
    : "…";
  const shopifyStatus = commerce
    ? commerce.connected
      ? commerce.error
        ? "À vérifier"
        : "Connecté"
      : "À connecter"
    : "…";
  const automations = [
    {
      view: "playbook" as const,
      settings: "sending" as const,
      icon: Bot,
      label: "Réponses automatiques",
      status: reply
        ? reply.approvalRequired
          ? "Validation manuelle"
          : reply.enabled && reply.configured
            ? "Actives"
            : reply.enabled
              ? "À configurer"
              : "En pause"
        : "…",
    },
    {
      view: "deliveries" as const,
      settings: undefined,
      icon: Truck,
      label: "Retards de livraison",
      status: delivery
        ? delivery.config?.mode === "live"
          ? delivery.approvalRequired
            ? "Validation manuelle"
            : "Actifs"
          : delivery.config?.mode === "simulation"
            ? "Simulation"
            : delivery.config?.mode === "off"
              ? "En pause"
              : "À configurer"
        : "…",
    },
  ];
  return (
    <div className="space-y-6">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        {[
          {
            label: "À traiter",
            value: counts ? `${counts.open}${counts.openMore ? "+" : ""}` : null,
            icon: ListChecks,
            view: "inbox" as const,
            tone: "bg-primary/10 text-primary",
          },
          {
            label: "En cours",
            value: counts ? `${counts.inProgress}${counts.inProgressMore ? "+" : ""}` : null,
            icon: Clock3,
            view: "inbox" as const,
            tone: "bg-amber-50 text-amber-800",
          },
          {
            label: "En attente du client",
            value: counts ? `${counts.waiting}${counts.waitingMore ? "+" : ""}` : null,
            icon: Clock3,
            view: "inbox" as const,
            tone: "bg-sky-50 text-sky-800",
          },
          {
            label: "Réception email",
            value: mail ? emailStatus : null,
            icon: Mail,
            view: "playbook" as const,
            settings: "receiving" as const,
            tone: "bg-sky-50 text-sky-800",
          },
          {
            label: "Shopify",
            value: commerce ? shopifyStatus : null,
            icon: ShoppingBag,
            view: "shopify" as const,
            tone: "bg-emerald-50 text-emerald-800",
          },
        ].map(({ icon: Icon, ...metric }) => (
          <Link
            key={metric.label}
            to="/dashboard"
            search={{
              view: metric.view,
              shop,
              settings: metric.settings,
              review:
                metric.label === "En cours"
                  ? "in_progress"
                  : metric.label === "En attente du client"
                    ? "waiting_customer"
                    : undefined,
            }}
            className="group min-w-0 rounded-xl outline-offset-2"
          >
            <Card className="gap-0 py-0 transition-colors group-hover:border-primary/45">
              <CardContent className="px-4 py-4 sm:px-5">
                <div className="flex items-center justify-between gap-2">
                  <span className={`grid size-9 place-items-center rounded-lg ${metric.tone}`}>
                    <Icon className="size-4" aria-hidden="true" />
                  </span>
                  <ArrowUpRight
                    className="size-4 text-muted-foreground group-hover:text-primary"
                    aria-hidden="true"
                  />
                </div>
                <p className="mb-1 mt-3 text-sm text-muted-foreground">{metric.label}</p>
                {metric.value === null ? (
                  <Skeleton className="h-7 w-20" />
                ) : (
                  <p className="truncate text-xl font-semibold tracking-tight">{metric.value}</p>
                )}
              </CardContent>
            </Card>
          </Link>
        ))}
      </div>
      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
        <Card className="min-w-0 gap-0 py-0">
          <CardHeader className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-4 sm:px-5">
            <h2 className="font-semibold">Derniers tickets SAV</h2>
            <Button asChild variant="ghost" size="sm">
              <Link to="/dashboard" search={{ view: "inbox", shop, review: "all" }}>
                Voir tous les tickets <ChevronRight />
              </Link>
            </Button>
          </CardHeader>
          <CardContent className="px-0">
            {!inbox ? (
              <div className="space-y-3 p-5">
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-8 w-4/5" />
              </div>
            ) : inbox.page.length ? (
              <ul className="divide-y">
                {inbox.page.map((item) => (
                  <li key={item.conversationId ?? item.id}>
                    <button
                      type="button"
                      onClick={() => openEmail(item.id)}
                      className="flex w-full items-center gap-3 px-4 py-3.5 text-left hover:bg-muted/45 focus-visible:bg-muted sm:px-5"
                    >
                      <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
                        <Mail className="size-4" aria-hidden="true" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{item.subject}</span>
                        <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                          {item.from}
                        </span>
                      </span>
                      <time
                        className="shrink-0 text-xs text-muted-foreground"
                        dateTime={new Date(item.receivedAt).toISOString()}
                      >
                        {new Date(item.receivedAt).toLocaleDateString("fr-FR", {
                          day: "numeric",
                          month: "short",
                        })}
                      </time>
                      <ChevronRight
                        className="size-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="px-5 py-9 text-center text-sm text-muted-foreground">
                Aucun email SAV pour le moment.
              </p>
            )}
          </CardContent>
        </Card>
        <Card className="gap-0 py-0">
          <CardHeader className="border-b px-4 py-4 sm:px-5">
            <h2 className="font-semibold">Automatisations</h2>
          </CardHeader>
          <CardContent className="px-0">
            <ul className="divide-y">
              {automations.map((item) => {
                const Icon = item.icon;
                return (
                  <li key={item.view}>
                    <Link
                      to="/dashboard"
                      search={{ view: item.view, shop, settings: item.settings }}
                      className="flex items-center gap-3 px-4 py-4 hover:bg-muted/45 sm:px-5"
                    >
                      <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
                        <Icon className="size-4" aria-hidden="true" />
                      </span>
                      <span className="min-w-0 flex-1 text-sm font-medium">{item.label}</span>
                      <Badge variant="secondary" className="shrink-0">
                        {["Actifs", "Actives"].includes(item.status) && (
                          <CircleCheck aria-hidden="true" />
                        )}
                        {item.status}
                      </Badge>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

async function signOut() {
  await authClient.signOut();
  window.location.assign("/sign-in");
}
