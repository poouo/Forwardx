import { createTRPCReact } from "@trpc/react-query";
import type { AppRouter } from "../../../server/routers";
import { t } from "../i18n";

export const trpc = createTRPCReact<AppRouter>();

export function checkPanelApiResponse(response: Response): Response {
  const type = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (type === "text/html" || type === "application/xhtml+xml") {
    void response.body?.cancel().catch(() => {});
    throw new Error(t("面板接口返回了网页（HTTP {0}）。请检查反向代理、CDN 或访问验证配置。", [response.status]));
  }
  return response;
}
