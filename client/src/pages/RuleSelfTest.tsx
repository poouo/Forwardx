import { t as translateText } from "@/i18n";
import { forwardGroupSelfTestSource } from "../../../shared/forwardGroup";
import { LinkTestProbeView, parseLinkTestMessage, type LinkTestPlannedSegment } from "@/components/LinkTestLatencySummary";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { trpc } from "@/lib/trpc";
import { pollingInterval } from "@/lib/polling";
import { adaptivePollingInterval } from "@/lib/queryPolicy";
import { handoffManualTestResult } from "@/lib/manualTestCache";
import { Activity, Loader2 } from "lucide-react";
import { useState, useMemo, useEffect, useRef } from "react";
import { toast } from "@/lib/localizedToast";

export function SelfTestDialog({
  ruleId,
  ruleName,
  probeMethod,
  sourceLabel,
  targetLabel,
  nodeMeta,
  plannedSegments,
  open,
  onOpenChange,
}: {
  ruleId: number;
  ruleName: string;
  probeMethod?: "tcping" | "ping";
  sourceLabel?: string;
  targetLabel?: string;
  nodeMeta?: Record<string, any>;
  plannedSegments?: LinkTestPlannedSegment[];
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const utils = trpc.useUtils();
  const [optimisticTesting, setOptimisticTesting] = useState(false);
  const [activeTestId, setActiveTestId] = useState<number | null>(null);
  const manualTestRef = useRef(false);
  const { data: latest } = trpc.rules.latestTest.useQuery(
    { ruleId, includeActive: optimisticTesting },
    {
      enabled: open,
      refetchInterval: adaptivePollingInterval(pollingInterval("interactive", open)),
      refetchOnWindowFocus: false,
    }
  );
  const startMutation = trpc.rules.startSelfTest.useMutation({
    onSuccess: (data) => {
      const nextTestId = Number(data?.id) || 0;
      if (nextTestId > 0) {
        setActiveTestId(nextTestId);
      } else {
        setOptimisticTesting(false);
        setActiveTestId(null);
        manualTestRef.current = false;
      }
      utils.rules.latestTest.invalidate({ ruleId });
    },
    onError: (e) => {
      setOptimisticTesting(false);
      setActiveTestId(null);
      manualTestRef.current = false;
      toast.error(e?.message || translateText("下发失败"));
    },
  });

  const status = latest?.status as string | undefined;
  const isServerTesting = status === "pending" || status === "running";
  const isTerminalStatus = !!status && !isServerTesting;
  const latestTestId = Number((latest as any)?.id) || 0;
  useEffect(() => {
    if (!open) {
      setOptimisticTesting(false);
      setActiveTestId(null);
      manualTestRef.current = false;
    }
  }, [open]);
  useEffect(() => {
    if (!optimisticTesting || !activeTestId || !isTerminalStatus) return;
    if (latestTestId >= activeTestId) {
      handoffManualTestResult(
        latest,
        (result) => utils.rules.latestTest.setData(
          { ruleId, includeActive: false },
          result,
        ),
        () => setOptimisticTesting(false),
      );
      void Promise.all([
        utils.rules.trafficSummary.invalidate(),
        utils.rules.tcpingSeries.invalidate({ ruleId, hours: 24 }),
      ]);
      setActiveTestId(null);
      if (status === "success") manualTestRef.current = false;
    }
  }, [activeTestId, isTerminalStatus, latest, latestTestId, optimisticTesting, ruleId, status, utils]);
  useEffect(() => {
    if (!startMutation.isError) return;
    setOptimisticTesting(false);
    setActiveTestId(null);
  }, [startMutation.isError]);
  const isTesting = startMutation.isPending || optimisticTesting || isServerTesting;
  const isSuccess = status === "success";
  const isTimeout = status === "timeout";
  const awaitingNewTest = optimisticTesting && (!activeTestId || latestTestId < activeTestId);
  const displayedMessage = awaitingNewTest ? null : latest?.message;
  const parsedMessage = useMemo(() => parseLinkTestMessage(displayedMessage), [displayedMessage]);
  const testSource = forwardGroupSelfTestSource(latest);
  const testSegments: LinkTestPlannedSegment[] | undefined = parsedMessage.kind === "port-entry-summary" ? undefined : testSource ? [{
    from: testSource.label,
    to: testSource.targetLabel || targetLabel || ruleName,
    fromHostId: testSource.hostId,
    toHostId: null,
    fromMeta: nodeMeta?.[String(testSource.hostId)],
    toMeta: nodeMeta?.[testSource.targetLabel || targetLabel || ruleName],
  }] : plannedSegments;
  const plannedSegmentCount = testSegments?.length || parsedMessage.details.length || 0;
  const probeDialogSizeClass = plannedSegmentCount >= 3 ? "sm:max-w-4xl" : plannedSegmentCount >= 2 ? "sm:max-w-3xl" : "sm:max-w-xl";
  const lastFailureToastKey = useRef("");
  useEffect(() => {
    if (!open) {
      lastFailureToastKey.current = "";
      return;
    }
    const message = parsedMessage.message.trim();
    if (!isTesting && manualTestRef.current && latest && !isSuccess && isTerminalStatus) {
      const key = `${ruleId}:${status}:${latest?.updatedAt || ""}:${message}`;
      if (lastFailureToastKey.current !== key) {
        lastFailureToastKey.current = key;
        manualTestRef.current = false;
        toast.error(isTimeout ? translateText("转发链路自测超时") : translateText("转发链路自测失败"), { duration: 5000 });
      }
    }
  }, [open, isTesting, isSuccess, isTerminalStatus, isTimeout, latest, latest?.updatedAt, parsedMessage.message, ruleId, status]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={`${probeDialogSizeClass} min-w-0`}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Activity className="h-5 w-5" />{translateText("延迟探测")}</DialogTitle>
          <DialogDescription>{ruleName}</DialogDescription>
        </DialogHeader>

        {probeMethod === "ping" && <p className="text-xs leading-5 text-muted-foreground">{translateText("UDP 延迟仅供参考，不代表实际延迟。")}</p>}

        <LinkTestProbeView
          parsed={parsedMessage}
          fallbackLatencyMs={!awaitingNewTest && typeof latest?.latencyMs === "number" && latest.latencyMs > 0 ? latest.latencyMs : null}
          isSuccess={isSuccess}
          isTesting={isTesting}
          sourceLabel={testSource?.label || sourceLabel}
          targetLabel={targetLabel}
          nodeMeta={nodeMeta}
          plannedSegments={testSegments}
          ignorePlannedResultsWhenDetailsPresent
          compactFrom={3}
          roomyNodes
          mobileStacked
          wrapDesktopRows
        />

        <DialogFooter className="gap-2">
          <Button
            className="w-full min-w-0 gap-2 sm:w-auto sm:min-w-[112px]"
            disabled={isTesting}
            onClick={() => {
              manualTestRef.current = true;
              setOptimisticTesting(true);
              setActiveTestId(null);
              startMutation.mutate({ ruleId });
            }}
          >
            <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
              {isTesting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Activity className="h-4 w-4" />}
            </span>
            {isTesting ? translateText("探测中...") : translateText("链路测试")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
