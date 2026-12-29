import { useLayoutEffect, useRef, useState } from "react";
import { ImageOff, ZoomIn, ZoomOut } from "lucide-react";
import { t } from "@/i18n";

// Match the rendered package, never its display name or a market-supplied ID.
const captures = new Map([
  ["builtin-v1", "classic"],
  ["29a2206be999c9cc0f79a7af6a24ccee9ec8e8a47f691d9343d7bbf70af22ceb", "tide-old"],
  ["27c499c16165550738d035504417f409b4bb293b7c8fae0b42315bc423a8ca44", "tide-v1"],
  ["2b131f350a642a6c1452b68870e1ba37b9e463de1552811f5621c8d6d5c54d47", "hanami"],
  ["2ff8c2c9f08be28cfd06bfca4569a42fe29b720a07cdc2cd52e6c020d9904d2b", "iris-v1"],
  ["f518bdf2f6914d6a0862b50d829947c4404485d5148bb8d7ef0a300a45b0cd94", "lucent"],
]);

type ScreenshotProps = { revision: string; name: string; previewUrl?: string };

function imageSource({ revision, previewUrl }: ScreenshotProps) {
  const asset = captures.get(revision);
  return asset ? `/themes/screenshots/${asset}.jpg` : previewUrl;
}

export const screenshotDialogClass = "grid-cols-1 sm:max-w-[1650px] sm:p-4 sm:gap-3";

export function ThemeScreenshot(props: ScreenshotProps & { viewer?: boolean }) {
  const src = imageSource(props);
  const [failed, setFailed] = useState<string>();
  if (!src || src === failed) return <span className="flex aspect-[8/5] w-full flex-col items-center justify-center gap-2 bg-muted/30 text-sm text-muted-foreground">
        <ImageOff className="size-6" />{t("暂无主题截图")}
      </span>;
  const image = { src, alt: props.name + " · " + t("主题截图"), onError: () => setFailed(src) };
  return props.viewer ? <ScreenshotViewer key={src} {...image} />
    : <img loading="lazy" decoding="async" {...image} className="block aspect-[8/5] w-full bg-muted/30 object-contain" />;
}

function ScreenshotViewer(props: { src: string; alt: string; onError: () => void }) {
  const viewport = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState<{ x: number; y: number } | null>(null);
  const [canZoom, setCanZoom] = useState(false);
  useLayoutEffect(() => {
    const box = viewport.current!;
    const img = box.querySelector("img")!;
    if (focus) {
      box.scrollLeft = focus.x * img.clientWidth - box.clientWidth / 2;
      box.scrollTop = focus.y * img.clientHeight - box.clientHeight / 2;
      return;
    }
    box.scrollTo(0, 0);
    const observer = new ResizeObserver(() => setCanZoom(img.naturalWidth > img.clientWidth));
    observer.observe(img);
    return () => observer.disconnect();
  }, [focus]);
  const action = focus ? t("适应窗口") : t("查看原图");
  return <div className="relative min-w-0 overflow-hidden rounded-xl border bg-muted/30">
    <div ref={viewport} className="max-h-[max(12rem,calc(92svh-10rem))] overflow-auto overscroll-contain">
      <img {...props} className={focus ? "mx-auto block h-auto w-auto max-w-none cursor-zoom-out" : "mx-auto block h-auto w-auto max-w-full"}
        style={{ cursor: !focus && canZoom ? "zoom-in" : undefined }}
        onClick={event => {
          if (focus) return setFocus(null);
          if (!canZoom) return;
          const rect = event.currentTarget.getBoundingClientRect();
          setFocus({ x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height });
        }} />
    </div>
    {(focus || canZoom) && <button type="button" aria-label={action} title={action}
      className="absolute right-4 bottom-4 flex items-center gap-1 rounded-lg border bg-background px-2 py-1.5 text-xs text-foreground shadow-sm"
      onClick={() => setFocus(focus ? null : { x: 0, y: 0 })}>
      {focus ? <ZoomOut className="size-4" /> : <ZoomIn className="size-4" />}{focus ? action : "100%"}
    </button>}
  </div>;
}
