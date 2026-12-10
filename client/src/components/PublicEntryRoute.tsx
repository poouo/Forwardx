import { useEffect, useLayoutEffect, useState, type ComponentType } from "react";
import { useLocation } from "wouter";
import { t } from "@/i18n";
import { mobileAuth } from "@/lib/mobileAuth";
import { readSiteBranding } from "@/lib/siteBranding";
import { trpc } from "@/lib/trpc";
import { ForwardXLogo } from "./ForwardXLogo";
import { RoutePageError, useRouteModule } from "./RoutePage";

type EntryPage = "Login" | "PublicHome";
type EntryView = { page: EntryPage; Component: ComponentType<{ customHtml?: string }> };

export default function PublicEntryRoute({ login, authPending }: { login: boolean; authPending: boolean }) {
  const [, navigate] = useLocation();
  const checkHomepage = !login && !authPending && !mobileAuth.isNative;
  const settings = trpc.system.getSettings.useQuery(undefined, {
    enabled: checkHomepage,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const redirectToLogin = !login && !authPending && (mobileAuth.isNative || settings.data?.homepageEnabled === false);
  const targetPage = login || redirectToLogin ? "Login" : "PublicHome";
  const canShow = targetPage === "Login" || (checkHomepage && !settings.isPending);
  const { resource, snapshot } = useRouteModule(targetPage, targetPage === "Login" || checkHomepage);
  const Component = canShow && snapshot.status === "ready" ? snapshot.value?.default : undefined;
  const [previous, setPrevious] = useState<EntryView>();
  const view = Component ? { page: targetPage, Component } : previous;

  useEffect(() => {
    if (redirectToLogin) navigate("/login", { replace: true });
  }, [redirectToLogin, navigate]);

  useLayoutEffect(() => {
    if (!Component || (previous?.page === targetPage && previous.Component === Component)) return;
    if (previous && previous.page !== targetPage) window.scrollTo(0, 0);
    setPrevious({ page: targetPage, Component });
  }, [Component, previous, targetPage]);

  if (canShow && snapshot.status === "error") return <RoutePageError retry={() => void resource.load()} />;
  if (!view) {
    const branding = readSiteBranding();
    return (
      <main role="status" className="flex min-h-svh flex-col items-center justify-center gap-3 px-4 text-sm text-muted-foreground">
        <ForwardXLogo size={36} alt={branding.siteTitle} src={branding.siteLogoDataUrl} />
        <span>{t("加载中")}</span>
      </main>
    );
  }

  // Keep the visible page in place while the destination's module or settings load.
  const customHtml = view.page === "PublicHome" && settings.data?.homepageCustomEnabled ? settings.data.homepageHtml : undefined;
  return (
    <div key={view.page} className="public-entry-page" inert={!Component} aria-busy={!Component || undefined}>
      <view.Component customHtml={customHtml} />
    </div>
  );
}
