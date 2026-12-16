import { useEffect } from "react";
import { t } from "@/i18n";
import { Button } from "@/components/ui/button";

type MapQuery = {
  hasNextPage: boolean;
  isFetching: boolean;
  isError: boolean;
  isFetchNextPageError: boolean;
  isPlaceholderData: boolean;
  fetchNextPage: () => Promise<unknown>;
  refetch: () => Promise<unknown>;
};

export function MapPagination({ query }: { query: MapQuery }) {
  const { hasNextPage, isFetching, isError, isPlaceholderData, fetchNextPage } = query;
  useEffect(() => {
    if (!hasNextPage || isFetching || isError || isPlaceholderData) return;
    const load = () => void fetchNextPage();
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(load, { timeout: 1500 });
      return () => window.cancelIdleCallback(id);
    }
    const id = setTimeout(load, 120);
    return () => clearTimeout(id);
  }, [hasNextPage, isFetching, isError, isPlaceholderData, fetchNextPage]);
  if (!isError) return null;
  return <div role="alert" className="flex items-center gap-2 text-sm">
    {t("页面加载失败，请重试")}
    <Button size="sm" disabled={isFetching} onClick={() => void (query.isFetchNextPageError ? fetchNextPage() : query.refetch())}>{t("重试")}</Button>
  </div>;
}
