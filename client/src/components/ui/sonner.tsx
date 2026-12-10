import * as React from "react"
import { useTheme } from "@/contexts/ThemeContext"
import { useOverlayContainer } from "@/components/ui/overlay-root"
import { t } from "@/i18n"
import { toastCountdownStyle } from "@/lib/localizedToast"
import { cn } from "@/lib/utils"
import { createPortal } from "react-dom"
import { Toaster as Sonner } from "sonner"
import "@/styles/notifications.css"

type ToasterProps = React.ComponentProps<typeof Sonner>

const Toaster = ({ className, style, toastOptions, duration = 4000, ...props }: ToasterProps) => {
  const { resolvedTheme } = useTheme()
  const overlayContainer = useOverlayContainer()

  const toaster = (
    <Sonner
      theme={resolvedTheme}
      position="bottom-right"
      closeButton
      pauseWhenPageIsHidden
      duration={duration}
      gap={10}
      containerAriaLabel={t("通知")}
      className={cn("toaster pearl-notifications group", className)}
      style={{
        ...toastCountdownStyle(toastOptions?.duration || duration || 4000),
        "--forwardx-toast-system": JSON.stringify(t("系统通知")),
        "--forwardx-toast-success": JSON.stringify(t("操作成功")),
        "--forwardx-toast-error": JSON.stringify(t("操作失败")),
        "--forwardx-toast-warning": JSON.stringify(t("警告")),
        "--forwardx-toast-loading": JSON.stringify(t("处理中")),
        zIndex: 200,
        ...style,
      } as React.CSSProperties}
      toastOptions={{
        ...toastOptions,
        classNames: {
          // Sonner owns these theme variables. Using the panel's foreground
          // token here can override them when the portal is outside `.dark`,
          // producing black text on a dark toast (and the reverse in light mode).
          toast: "pearl-toast group toast",
          actionButton: "group-[.toast]:bg-primary group-[.toast]:text-primary-foreground",
          cancelButton: "group-[.toast]:bg-muted group-[.toast]:text-muted-foreground",
          ...toastOptions?.classNames,
        },
      }}
      {...props}
    />
  )

  return overlayContainer ? createPortal(toaster, overlayContainer) : toaster
}

export { Toaster }
