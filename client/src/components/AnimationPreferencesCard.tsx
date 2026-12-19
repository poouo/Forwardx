import { useId } from "react";
import { Sparkles } from "lucide-react";
import { useAuth } from "@/_core/hooks/useAuth";
import { t } from "@/i18n";
import { animationLevelOf, type AnimationLevel } from "@/lib/motionPreference";
import { toast } from "@/lib/localizedToast";
import { trpc } from "@/lib/trpc";
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card";
import { Label } from "./ui/label";

export function AnimationPreferenceControl({ level, checked, disabled, onChange }: {
  level?: AnimationLevel;
  checked?: boolean;
  disabled?: boolean;
  onChange: (level: AnimationLevel | boolean) => void;
}) {
  level = level ?? (checked === false ? "off" : "standard");
  const groupId = useId();
  if (checked !== undefined) {
    const legacyId = groupId + "-legacy";
    return <div className="flex items-center justify-between gap-3 rounded-lg border border-border/40 bg-muted/15 p-3"><Label htmlFor={legacyId} className="min-w-0 text-sm font-medium">{t("界面动画")}</Label><button type="button" role="switch" id={legacyId} aria-checked={checked} disabled={disabled} onClick={() => onChange(!checked)} className="rounded-full px-3 py-1.5">{checked ? t("增强") : t("关")}</button></div>;
  }
  const options: { value: AnimationLevel; label: string }[] = [
    { value: "off", label: t("关") }, { value: "standard", label: t("标准") }, { value: "enhanced", label: t("增强") },
  ];
  return <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/40 bg-muted/15 p-3">
    <div className="min-w-0"><Label className="text-sm font-medium">{t("界面动画")}</Label>
      <p className="mt-1 text-xs text-muted-foreground">{t("标准档关闭页面切换和菜单滑动，增强档开启完整动画。")}</p></div>
    <div role="radiogroup" aria-label={t("界面动画")} className="inline-flex shrink-0 rounded-full border border-border/70 bg-background p-1">
      {options.map(option => <button key={option.value} type="button" role="radio"
        id={groupId + "-" + option.value} aria-checked={level === option.value} disabled={disabled}
        onClick={() => { if (level !== option.value) onChange(option.value); }}
        className={"rounded-full px-3 py-1.5 text-sm transition-none " + (level === option.value ? "bg-primary text-primary-foreground shadow-sm" : "text-muted-foreground hover:text-foreground")}>
        {option.label}</button>)}
    </div>
  </div>;
}
export default function AnimationPreferencesCard() {
  const { user, loading } = useAuth();
  const utils = trpc.useUtils();
  const update = trpc.auth.updateProfile.useMutation({
    onMutate: async (input) => {
      await utils.auth.me.cancel();
      const previous = utils.auth.me.getData();
      if (previous) utils.auth.me.setData(undefined, { ...previous, animationLevel: typeof input.animationLevel === "string" ? input.animationLevel : input.animationLevel ? "enhanced" : "off", animationsEnabled: typeof input.animationLevel === "boolean" ? input.animationLevel : input.animationLevel !== "off" });
      return { previous };
    },
    onError: (error, _input, context) => {
      if (context?.previous?.id === utils.auth.me.getData()?.id) utils.auth.me.setData(undefined, context?.previous);
      toast.error(error.message);
    },
    onSettled: () => utils.auth.me.invalidate(),
  });
  return <Card className="border-border/50 bg-card/70">
    <CardHeader><CardTitle className="flex items-center gap-2 text-base"><Sparkles className="h-4 w-4 text-primary" />{t("界面偏好")}</CardTitle></CardHeader>
    <CardContent><AnimationPreferenceControl level={animationLevelOf(user)} disabled={loading || !user || update.isPending}
      onChange={selected => { const animationLevel = typeof selected === "boolean" ? (selected ? "enhanced" : "off") : selected; update.mutate({ animationLevel, animationsEnabled: animationLevel !== "off" }); }} /></CardContent>
  </Card>;
}
