export const CRISP_SUPPORT_PLUGIN_ID = "crisp-support";

export function normalizeCrispWebsiteId(value: unknown) {
  const id = typeof value === "string" ? value.trim().toLowerCase() : "";
  return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ? id : null;
}

export function crispChatUrl(websiteId: string, locale: string) {
  const url = new URL("https://go.crisp.chat/chat/embed/");
  url.searchParams.set("website_id", websiteId);
  url.searchParams.set("locale", locale);
  return url.href;
}
