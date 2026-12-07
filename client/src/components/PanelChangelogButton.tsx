import { useState } from "react";
import { FileText, Loader2 } from "lucide-react";
import { getLanguage, t } from "@/i18n";
import { markdownToHtml } from "@/lib/htmlContent";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { sanitizeHtml } from "@shared/htmlSanitizer";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "./ui/dialog";

export default function PanelChangelogButton({ version, rollback, className }: {
  version?: string | null;
  rollback?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const title = rollback ? t("回退日志") : t("升级日志");
  const changelog = trpc.system.panelChangelog.useQuery(
    { version: version || undefined, language: getLanguage() === "en" ? "en" : "zh-CN" },
    { enabled: open, staleTime: 5 * 60_000, refetchOnWindowFocus: false, retry: false },
  );

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="ghost" className={cn("gap-2", className)}>
          <FileText className="h-4 w-4" />{title}
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-2xl" aria-describedby={undefined}>
        <DialogTitle>{title}</DialogTitle>
        {changelog.isFetching && !changelog.data ? (
          <p role="status" className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
            <Loader2 className="forwardx-icon-spin h-4 w-4" />{t("正在加载")}
          </p>
        ) : changelog.data?.notes ? (
          <div className="forwardx-rich-text max-h-[60svh] overflow-auto rounded-lg border bg-muted/20 p-4 text-sm leading-6 [overflow-wrap:anywhere]"
            dangerouslySetInnerHTML={{ __html: sanitizeHtml(markdownToHtml(changelog.data.notes)) }} />
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <p role={changelog.isError ? "alert" : "status"} className="text-muted-foreground">
              {changelog.isError ? t("升级日志加载失败") : t("此版本暂无升级日志")}
            </p>
            {changelog.isError && <Button type="button" variant="outline" size="sm" onClick={() => void changelog.refetch()}>{t("重试")}</Button>}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
