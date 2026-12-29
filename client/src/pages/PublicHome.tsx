import { t as translateText } from "@/i18n";
import GoogleLoginButton from "@/components/GoogleLoginButton";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { createHomepageDocument } from "@/lib/homepageHtml";
import { trpc } from "@/lib/trpc";
import { ArrowRight, Gauge, Lock, Network, Server, ShieldCheck, WalletCards, Zap } from "lucide-react";
import { toast } from "@/lib/localizedToast";
import { Link } from "wouter";
import { ForwardXLogo } from "@/components/ForwardXLogo";
import { prefetchRoute } from "@/lib/routeModules";

const REGISTRATION_CLOSED_MESSAGE = "当前注册未开放，请联系管理员";

const features = [
  { title: translateText("多主机 Agent 管理"), text: translateText("统一接入多台 Linux 服务器，面板不保存 SSH 密钥。"), icon: Server },
  { title: translateText("端口与隧道转发"), text: translateText("管理 TCP、UDP、隧道和转发链。"), icon: Network },
  { title: translateText("权限与套餐"), text: translateText("按用户分配转发资源、流量和有效期。"), icon: ShieldCheck },
  { title: translateText("流量统计与提醒"), text: translateText("展示转发流量趋势，并可通过邮件提醒临期和流量不足。"), icon: Gauge },
];

function CustomPublicHome({ html }: { html: string }) {
  const srcDoc = createHomepageDocument(html);
  return (
    <iframe
      title="ForwardX custom homepage"
      className="h-svh w-full border-0 bg-background"
      sandbox="allow-scripts allow-forms allow-popups allow-top-navigation-by-user-activation"
      srcDoc={srcDoc}
    />
  );
}

export default function PublicHome({ customHtml }: { customHtml?: string }) {
  return customHtml?.trim() ? <CustomPublicHome html={customHtml} /> : <BuiltInPublicHome />;
}

function prefetchLogin() {
  prefetchRoute("/login");
}

function BuiltInPublicHome() {
  const { data: info } = trpc.system.publicInfo.useQuery(undefined, { refetchOnWindowFocus: false });
  const registrationEnabled = info?.registrationEnabled !== false;
  const siteTitle = (info?.siteTitle || "ForwardX").trim() || "ForwardX";

  const handleRegisterClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (registrationEnabled) return;
    event.preventDefault();
    toast.info(REGISTRATION_CLOSED_MESSAGE);
  };

  return (
    <div data-theme-part="public-home" className="public-home-shell min-h-screen text-foreground">
      <header className="mx-auto flex w-full max-w-6xl items-center justify-between px-4 py-5">
        <Link href="/" className="flex items-center gap-3">
          <ForwardXLogo size={36} alt={siteTitle} src={info?.siteLogoDataUrl} />
          <span className="text-lg font-semibold tracking-tight">{siteTitle}</span>
        </Link>
        <div className="flex items-center gap-2">
          <Button variant="ghost" asChild>
            <Link href="/login" onPointerEnter={prefetchLogin} onFocus={prefetchLogin}>{translateText("登录")}</Link>
          </Button>
          <Button asChild>
            <Link href="/login?mode=register" onPointerEnter={prefetchLogin} onFocus={prefetchLogin} onClick={handleRegisterClick}>{translateText("注册")}</Link>
          </Button>
        </div>
      </header>

      <main>
        <section className="mx-auto grid min-h-[calc(100vh-84px)] w-full max-w-6xl items-center gap-8 px-4 pb-12 pt-6 lg:grid-cols-[1.05fr_0.95fr]">
          <div className="space-y-6">
            <Badge variant="outline" className="w-fit gap-2 border-primary/25 bg-background/55 px-3 py-1.5 text-primary backdrop-blur">
              <span className="h-1.5 w-1.5 rounded-full bg-primary" />{translateText("面向 Linux 服务器的转发管理面板")}</Badge>
            <div className="space-y-4">
              <h1 className="max-w-3xl text-4xl font-bold tracking-tight sm:text-5xl lg:text-6xl">{siteTitle}</h1>
              <p className="max-w-2xl text-base leading-7 text-muted-foreground sm:text-lg">{translateText("统一管理转发、隧道、用户和流量。")}</p>
            </div>
            <div className="flex flex-col gap-3 sm:flex-row">
              <Button size="lg" asChild>
                <Link href="/login" onPointerEnter={prefetchLogin} onFocus={prefetchLogin}>{translateText("进入面板")}<ArrowRight className="ml-2 h-4 w-4" />
                </Link>
              </Button>
              <Button size="lg" variant="outline" asChild>
                <Link href="/login?mode=register" onPointerEnter={prefetchLogin} onFocus={prefetchLogin} onClick={handleRegisterClick}>{translateText("创建账号")}</Link>
              </Button>
            </div>
            <GoogleLoginButton className="max-w-sm" />
          </div>

          <div className="grid gap-3">
            <Card disableEnterAnimation className="border-border/50 bg-card/85 shadow-xl shadow-foreground/5 backdrop-blur-xl">
              <CardContent className="p-5">
                <div className="grid gap-3 sm:grid-cols-2">
                  {features.map((feature) => {
                    const Icon = feature.icon;
                    return (
                      <div key={feature.title} className="rounded-lg border border-border/40 bg-background/75 p-4">
                        <div className="flex h-9 w-9 items-center justify-center rounded-md bg-primary/10 text-primary">
                          <Icon className="h-4 w-4" />
                        </div>
                        <h2 className="mt-3 text-sm font-semibold">{feature.title}</h2>
                        <p className="mt-1 text-xs leading-5 text-muted-foreground">{feature.text}</p>
                      </div>
                    );
                  })}
                </div>
              </CardContent>
            </Card>

            <div className="grid grid-cols-3 gap-3">
              <div className="rounded-lg border border-border/50 bg-card/80 p-3 text-center shadow-sm backdrop-blur">
                <Zap className="mx-auto h-4 w-4 text-chart-4" />
                <p className="mt-2 text-xs text-muted-foreground">{translateText("在线升级")}</p>
              </div>
              <div className="rounded-lg border border-border/50 bg-card/80 p-3 text-center shadow-sm backdrop-blur">
                <WalletCards className="mx-auto h-4 w-4 text-chart-2" />
                <p className="mt-2 text-xs text-muted-foreground">{translateText("套餐支付")}</p>
              </div>
              <div className="rounded-lg border border-border/50 bg-card/80 p-3 text-center shadow-sm backdrop-blur">
                <Lock className="mx-auto h-4 w-4 text-primary" />
                <p className="mt-2 text-xs text-muted-foreground">{translateText("加密通信")}</p>
              </div>
            </div>
          </div>
        </section>
      </main>

      <footer className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-3 px-4 pb-6 text-xs text-muted-foreground">
        <span>ForwardX v{info?.version || "-"}</span>
        <div className="flex items-center gap-3">
          <a href={info?.repoUrl || "#"} target="_blank" rel="noopener noreferrer" className="hover:text-foreground">
            GitHub
          </a>
          <span className="text-muted-foreground/45">|</span>
          <a href="https://poouo.github.io/Forwardx/" target="_blank" rel="noopener noreferrer" className="hover:text-foreground">{translateText("使用教程")}</a>
          <span className="text-muted-foreground/45">|</span>
          <a href="https://t.me/ForwardX_panel" target="_blank" rel="noopener noreferrer" className="hover:text-foreground">{translateText("Telegram 群组")}</a>
        </div>
      </footer>
    </div>
  );
}
