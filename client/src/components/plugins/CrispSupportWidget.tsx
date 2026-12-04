import * as DialogPrimitive from "@radix-ui/react-dialog";
import { ExternalLink, LoaderCircle, X } from "lucide-react";
import { useEffect, useState } from "react";
import { crispChatUrl } from "@shared/crispSupport";
import { useAuth } from "@/_core/hooks/useAuth";
import { Dialog, DialogClose, DialogPortal, DialogTrigger } from "@/components/ui/dialog";
import { useTheme } from "@/contexts/ThemeContext";
import { getLanguage, t } from "@/i18n";
import { trpc } from "@/lib/trpc";
import "./CrispSupportWidget.css";

const supportLogo = new URL("../../assets/crisp-support.webp", import.meta.url).href;

function CrispChatFrame({ url }: { url: string }) {
  const [state, setState] = useState<"loading" | "loaded" | "error">("loading");

  useEffect(() => {
    if (state !== "loading") return;
    const timer = window.setTimeout(() => setState("error"), 12_000);
    return () => window.clearTimeout(timer);
  }, [state]);

  return (
    <div className="crisp-support-chat">
      <iframe
        className="crisp-support-frame"
        title={t("在线客服聊天")}
        src={url}
        sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox"
        referrerPolicy="no-referrer"
        onLoad={() => setState("loaded")}
        onError={() => setState("error")}
      />
      {state !== "loaded" && <div className="crisp-support-status" role="status">
        {state === "loading" ? <>
          <LoaderCircle aria-hidden="true" className="size-5 motion-safe:animate-spin" />
          <span>{t("正在连接在线客服")}</span>
        </> : <>
          <span>{t("在线客服加载较慢")}</span>
          <a href={url} target="_blank" rel="noopener noreferrer">{t("新窗口打开")}</a>
        </>}
      </div>}
    </div>
  );
}

export function CrispSupportChat({ websiteId, dock }: { websiteId: string; dock: "left" | "right" }) {
  const { resolvedTheme } = useTheme();
  const url = crispChatUrl(websiteId, getLanguage() === "en" ? "en" : "zh-CN");

  return (
    <Dialog modal={false}>
      <DialogTrigger className="crisp-support-trigger" data-dock={dock} data-mode={resolvedTheme}>
        <img alt="" src={supportLogo} width={32} height={32} />
        <span>{t("在线客服")}</span>
      </DialogTrigger>
      <DialogPortal>
        <DialogPrimitive.Content
          className="crisp-support-panel"
          data-dock={dock}
          data-mode={resolvedTheme}
          aria-describedby={undefined}
          onInteractOutside={event => event.preventDefault()}
        >
          <header className="crisp-support-header">
            <img alt="" src={supportLogo} width={40} height={40} />
            <DialogPrimitive.Title className="min-w-0 flex-1 truncate font-semibold">{t("在线客服")}</DialogPrimitive.Title>
            <a className="crisp-support-action" href={url} target="_blank" rel="noopener noreferrer" aria-label={t("在新窗口打开在线客服")} title={t("在新窗口打开在线客服")}>
              <ExternalLink aria-hidden="true" className="size-4" />
            </a>
            <DialogClose className="crisp-support-action" aria-label={t("关闭")} title={t("关闭")}>
              <X aria-hidden="true" className="size-5" />
            </DialogClose>
          </header>
          <CrispChatFrame key={url} url={url} />
        </DialogPrimitive.Content>
      </DialogPortal>
    </Dialog>
  );
}

export default function CrispSupportWidget() {
  const { user } = useAuth();
  const { data: pluginsEnabled } = trpc.system.publicInfo.useQuery(undefined, {
    enabled: !!user,
    select: info => info.pluginsEnabled === true,
  });
  const { data } = trpc.plugins.crispSupport.useQuery(undefined, {
    enabled: !!user && pluginsEnabled === true,
    staleTime: 30_000,
    retry: false,
  });

  if (!user || !pluginsEnabled || !data) return null;
  return <CrispSupportChat key={`${user.id}:${data.websiteId}`} {...data} />;
}
