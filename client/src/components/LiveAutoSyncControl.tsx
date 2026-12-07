import React, { useState } from "react";
import { RefreshCw } from "lucide-react";

interface LiveAutoSyncControlProps {
  onRefresh: () => void | Promise<unknown>;
  isRefreshing?: boolean;
  intervalSec?: number;
  storageKey?: string;
  compact?: boolean;
}

export function LiveAutoSyncControl({
  onRefresh,
  isRefreshing = false,
  compact = false,
}: LiveAutoSyncControlProps) {
  const [manualBusy, setManualBusy] = useState(false);
  const busy = isRefreshing || manualBusy;

  const handleClick = async () => {
    if (busy) return;
    setManualBusy(true);
    try {
      await Promise.resolve(onRefresh());
    } finally {
      setManualBusy(false);
    }
  };

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={busy}
      aria-label="Actualizează lista"
      title="Actualizează lista manual"
      className={`apple-btn-glass ${
        compact ? "h-9 px-3.5" : "h-9 px-3.5"
      } rounded-full text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center gap-1.5 transition-all cursor-pointer shrink-0 whitespace-nowrap disabled:opacity-60`}
    >
      <RefreshCw
        className={`w-3.5 h-3.5 shrink-0 ${busy ? "animate-spin text-primary" : ""}`}
      />
      <span>Actualizează</span>
    </button>
  );
}

export default LiveAutoSyncControl;
