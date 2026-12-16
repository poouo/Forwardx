import { t } from "@/i18n";
import { Label } from "@/components/ui/label";
import { Select,SelectContent,SelectItem,SelectTrigger,SelectValue } from "@/components/ui/select";

type Family = "ipv4" | "ipv6" | null;
export type FamilyFields = {listenFamily: Family; targetFamily: Family};
export function supportsFamilies(tool: string) {
  return ["realm","socat","nginx","gost"].includes(tool);
}
export function ForwardFamilyFields({value,onChange,resource}:{
  value:FamilyFields;onChange:(update:Partial<FamilyFields>)=>void;
  resource?:{listenFamily?:string|null;targetFamily?:string|null};
}){
  return <div className="col-span-full space-y-2">
    <div className="grid gap-3 sm:grid-cols-2">
      {(["listenFamily","targetFamily"] as const).map(key=>{
        const locked=resource?.[key];
        return <div key={key} className="space-y-2">
          <Label htmlFor={key}>{key==="listenFamily"?t("入口监听"):t("回源地址族")}</Label>
          <Select disabled={!!locked} value={locked || value[key] || "auto"} onValueChange={next=>onChange({[key]:next==="auto"?null:next})}>
            <SelectTrigger id={key}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">{resource?t("继承资源"):t("沿用默认行为")}</SelectItem>
              <SelectItem value="ipv4">{t("仅 IPv4")}</SelectItem>
              <SelectItem value="ipv6">{t("仅 IPv6")}</SelectItem>
            </SelectContent>
          </Select>
        </div>;
      })}
    </div>
    <p className="text-xs leading-relaxed text-muted-foreground">{t("限制监听需要入口 Agent v2.2.220+。回源由面板按指定地址族解析，缺少匹配记录时停止转发。DDNS 记录独立设置。")}</p>
  </div>;
}
