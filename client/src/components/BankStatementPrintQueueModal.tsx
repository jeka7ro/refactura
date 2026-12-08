import { useEffect, useRef, useState, useCallback } from "react";
import {
  Printer,
  Loader2,
  X,
  Check,
  RotateCcw,
  SkipForward,
  FileText,
  Files,
  Pause,
} from "lucide-react";
import { toast } from "sonner";
import { formatStatementPeriodLabel } from "@/lib/statementMonthGroups";

export interface PrintableStatementItem {
  id: number;
  bankName?: string | null;
  currency?: string | null;
  periodStart?: string | null;
  periodEnd?: string | null;
  statementMonth?: string | null;
  fileName?: string | null;
}

const PRINT_IFRAME_ID = "facturaspv-stmt-print-iframe";

export async function fetchStatementPrintablePdfBlobUrl(
  statementId: number
): Promise<string> {
  const token =
    typeof window !== "undefined" ? localStorage.getItem("authToken") : null;
  const res = await fetch(`/api/pdf/bank-statement/${statementId}?print=1`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    credentials: "include",
  });
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if (!res.ok || ct.includes("text/html")) {
    const errPayload = await res.json().catch(() => null);
    throw new Error(
      errPayload?.error || "Fișierul PDF al extrasului nu a putut fi încărcat."
    );
  }
  const buf = await res.arrayBuffer();
  const pdfBlob = new Blob([buf], { type: "application/pdf" });
  return URL.createObjectURL(pdfBlob);
}

export async function fetchCombinedStatementsPrintablePdfBlobUrl(
  statementIds: number[]
): Promise<string> {
  const token =
    typeof window !== "undefined" ? localStorage.getItem("authToken") : null;
  const idsParam = statementIds.join(",");
  const res = await fetch(
    `/api/pdf/bank-statements-combined?ids=${encodeURIComponent(idsParam)}&print=1`,
    {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      credentials: "include",
    }
  );
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if (!res.ok || ct.includes("text/html")) {
    const errPayload = await res.json().catch(() => null);
    throw new Error(
      errPayload?.error || "Fișierul PDF cumulat nu a putut fi generat."
    );
  }
  const buf = await res.arrayBuffer();
  const pdfBlob = new Blob([buf], { type: "application/pdf" });
  return URL.createObjectURL(pdfBlob);
}

export function triggerPdfBlobUrlPrint(
  blobUrl: string,
  onReady?: () => void
): void {
  if (typeof document === "undefined") return;
  const old = document.getElementById(PRINT_IFRAME_ID);
  if (old && old.parentNode) {
    old.parentNode.removeChild(old);
  }

  const iframe = document.createElement("iframe");
  iframe.id = PRINT_IFRAME_ID;
  iframe.title = "Printare extras de cont";
  iframe.style.position = "fixed";
  iframe.style.right = "0";
  iframe.style.bottom = "0";
  iframe.style.width = "1px";
  iframe.style.height = "1px";
  iframe.style.opacity = "0";
  iframe.style.pointerEvents = "none";
  iframe.style.border = "0";

  let printed = false;
  const invokePrint = () => {
    if (printed) return;
    printed = true;
    setTimeout(() => {
      try {
        iframe.contentWindow?.focus();
        iframe.contentWindow?.print();
        onReady?.();
      } catch {
        window.open(blobUrl, "_blank");
        onReady?.();
      }
    }, 180);
  };

  iframe.onload = invokePrint;
  iframe.src = blobUrl;
  document.body.appendChild(iframe);
}

export async function printSingleBankStatement(
  stmt: PrintableStatementItem
): Promise<void> {
  const toastId = toast.loading(
    `Se pregătește pentru print: ${stmt.bankName || "Extras"}…`
  );
  try {
    const blobUrl = await fetchStatementPrintablePdfBlobUrl(stmt.id);
    toast.dismiss(toastId);
    triggerPdfBlobUrlPrint(blobUrl);
    setTimeout(() => {
      URL.revokeObjectURL(blobUrl);
    }, 120_000);
  } catch (err: any) {
    toast.dismiss(toastId);
    toast.error(err?.message || "Eroare la trimiterea extrasului la print.");
  }
}

interface BankStatementPrintQueueModalProps {
  items: PrintableStatementItem[];
  isOpen: boolean;
  onClose: () => void;
}

export default function BankStatementPrintQueueModal({
  items,
  isOpen,
  onClose,
}: BankStatementPrintQueueModalProps) {
  const [printMode, setPrintMode] = useState<"choose" | "separate">("choose");
  const [isCombining, setIsCombining] = useState(false);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [isLoadingPdf, setIsLoadingPdf] = useState(false);
  const [autoAdvance, setAutoAdvance] = useState(true);
  const [isAutoWaiting, setIsAutoWaiting] = useState(false);
  const [completedAll, setCompletedAll] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const blobUrlsRef = useRef<string[]>([]);
  const dialogOpenedAtRef = useRef<number>(0);
  const waitingForReturnRef = useRef<boolean>(false);
  const autoTimerRef = useRef<number | null>(null);
  const nextBtnRef = useRef<HTMLButtonElement | null>(null);

  const clearAutoTimer = useCallback(() => {
    if (autoTimerRef.current !== null) {
      window.clearTimeout(autoTimerRef.current);
      autoTimerRef.current = null;
    }
    setIsAutoWaiting(false);
  }, []);

  const cleanupBlobs = useCallback(() => {
    for (const u of blobUrlsRef.current) {
      try {
        URL.revokeObjectURL(u);
      } catch {}
    }
    blobUrlsRef.current = [];
  }, []);

  const sendIndexToPrint = useCallback(
    async (idx: number) => {
      if (!items[idx]) return;
      clearAutoTimer();
      setErrorMsg(null);
      setIsLoadingPdf(true);
      waitingForReturnRef.current = false;

      try {
        const blobUrl = await fetchStatementPrintablePdfBlobUrl(items[idx].id);
        blobUrlsRef.current.push(blobUrl);
        setIsLoadingPdf(false);
        triggerPdfBlobUrlPrint(blobUrl, () => {
          dialogOpenedAtRef.current = Date.now();
          waitingForReturnRef.current = true;
          setTimeout(() => {
            nextBtnRef.current?.focus();
          }, 250);
        });
      } catch (err: any) {
        setIsLoadingPdf(false);
        setErrorMsg(
          err?.message || "Nu s-a putut încărca PDF-ul acestui extras."
        );
      }
    },
    [items, clearAutoTimer]
  );

  useEffect(() => {
    if (!isOpen || items.length === 0) {
      clearAutoTimer();
      waitingForReturnRef.current = false;
      return;
    }
    setCurrentIndex(0);
    setCompletedAll(false);
    setErrorMsg(null);
    setIsCombining(false);

    if (items.length === 1) {
      setPrintMode("separate");
      sendIndexToPrint(0);
    } else {
      setPrintMode("choose");
    }

    return () => {
      clearAutoTimer();
      waitingForReturnRef.current = false;
      cleanupBlobs();
    };
  }, [isOpen, items, sendIndexToPrint, clearAutoTimer, cleanupBlobs]);

  const handleChooseCombinedOnePage = useCallback(async () => {
    if (isCombining || items.length === 0) return;
    setErrorMsg(null);
    setIsCombining(true);
    try {
      const blobUrl = await fetchCombinedStatementsPrintablePdfBlobUrl(
        items.map((x) => x.id)
      );
      setIsCombining(false);
      triggerPdfBlobUrlPrint(blobUrl, () => {
        onClose();
      });
      window.setTimeout(() => {
        try {
          URL.revokeObjectURL(blobUrl);
        } catch {}
      }, 120_000);
    } catch (err: any) {
      setIsCombining(false);
      setErrorMsg(
        err?.message || "Eroare la generarea PDF-ului cumulat pentru printare."
      );
    }
  }, [isCombining, items, onClose]);

  const handleChooseSeparateEach = useCallback(() => {
    if (isCombining || items.length === 0) return;
    setErrorMsg(null);
    setCurrentIndex(0);
    setCompletedAll(false);
    setPrintMode("separate");
    sendIndexToPrint(0);
  }, [isCombining, items.length, sendIndexToPrint]);

  const handleAdvanceNext = useCallback(() => {
    clearAutoTimer();
    waitingForReturnRef.current = false;
    setCurrentIndex((prev) => {
      const next = prev + 1;
      if (next >= items.length) {
        setCompletedAll(true);
        toast.success(
          `Toate cele ${items.length} extrase au fost trimise separat la imprimantă.`
        );
        return prev;
      }
      sendIndexToPrint(next);
      return next;
    });
  }, [items.length, sendIndexToPrint, clearAutoTimer]);

  // Detect return from native browser Print dialog to optionally auto-advance to next separate print job
  useEffect(() => {
    if (!isOpen || completedAll) return;

    const onReturnFromPrintDialog = () => {
      if (!waitingForReturnRef.current) return;
      const elapsed = Date.now() - dialogOpenedAtRef.current;
      if (elapsed < 850) return;
      waitingForReturnRef.current = false;

      if (!autoAdvance) return;

      setIsAutoWaiting(true);
      autoTimerRef.current = window.setTimeout(() => {
        autoTimerRef.current = null;
        setIsAutoWaiting(false);
        handleAdvanceNext();
      }, 950);
    };

    window.addEventListener("focus", onReturnFromPrintDialog);
    window.addEventListener("afterprint", onReturnFromPrintDialog);
    return () => {
      window.removeEventListener("focus", onReturnFromPrintDialog);
      window.removeEventListener("afterprint", onReturnFromPrintDialog);
    };
  }, [isOpen, completedAll, autoAdvance, handleAdvanceNext]);

  if (!isOpen || items.length === 0) return null;

  if (printMode === "choose") {
    return (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 dark:bg-black/70 backdrop-blur-sm p-3 sm:p-5 overscroll-contain"
        onClick={(e) => {
          if (e.target === e.currentTarget && !isCombining) {
            onClose();
          }
        }}
      >
        <div className="bg-white dark:bg-[#1c1c1e] border border-black/[0.08] dark:border-white/[0.10] rounded-[22px] shadow-2xl w-full max-w-lg flex flex-col overflow-hidden overscroll-contain tabular-nums">
          {/* Header */}
          <div className="px-4 sm:px-5 py-3.5 border-b border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between gap-3">
            <div className="min-w-0">
              <h2 className="text-[15.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                Cum vrei să printezi cele {items.length} extrase?
              </h2>
              <p className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                Alege între o singură fișă cumulată sau câte un document separat per extras.
              </p>
            </div>

            <button
              type="button"
              disabled={isCombining}
              onClick={onClose}
              title="Închide"
              aria-label="Închide"
              className="apple-btn-glass w-8 h-8 rounded-full flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] shrink-0 cursor-pointer disabled:opacity-50"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          {/* Choice Options */}
          <div className="p-4 sm:p-5 space-y-2.5">
            {/* Option 1: All together on one page */}
            <div
              role="button"
              tabIndex={0}
              aria-label="Printează toate pe o pagină (cumulat)"
              onClick={handleChooseCombinedOnePage}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  handleChooseCombinedOnePage();
                }
              }}
              className={`group rounded-2xl border border-black/[0.08] dark:border-white/[0.10] bg-[#f8f8fa] dark:bg-[#242426] hover:bg-[#f0f0f4] dark:hover:bg-[#2c2c2e] px-3.5 py-3 flex items-center justify-between gap-3 transition-colors select-none touch-manipulation ${
                isCombining ? "opacity-70 pointer-events-none" : "cursor-pointer"
              }`}
            >
              <div className="flex items-start gap-3 min-w-0">
                <span className="w-9 h-9 rounded-full bg-white dark:bg-[#1c1c1e] border border-black/[0.06] dark:border-white/[0.08] flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] shrink-0 mt-0.5">
                  {isCombining ? (
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <FileText className="w-4 h-4" aria-hidden="true" />
                  )}
                </span>
                <div className="min-w-0">
                  <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                    Toate pe o pagină (cumulat)
                  </div>
                  <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] leading-snug mt-0.5">
                    Unește tranzacțiile celor {items.length} extrase într-un singur document A4 continuu.
                  </div>
                </div>
              </div>

              <span className="w-8 h-8 rounded-full bg-white dark:bg-[#1c1c1e] border border-black/[0.06] dark:border-white/[0.08] flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] shrink-0">
                <Printer className="w-3.5 h-3.5" aria-hidden="true" />
              </span>
            </div>

            {/* Option 2: Separate (each statement individually) */}
            <div
              role="button"
              tabIndex={0}
              aria-label="Printează separat fiecare extras"
              onClick={handleChooseSeparateEach}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  handleChooseSeparateEach();
                }
              }}
              className={`group rounded-2xl border border-black/[0.08] dark:border-white/[0.10] bg-[#f8f8fa] dark:bg-[#242426] hover:bg-[#f0f0f4] dark:hover:bg-[#2c2c2e] px-3.5 py-3 flex items-center justify-between gap-3 transition-colors select-none touch-manipulation ${
                isCombining ? "opacity-70 pointer-events-none" : "cursor-pointer"
              }`}
            >
              <div className="flex items-start gap-3 min-w-0">
                <span className="w-9 h-9 rounded-full bg-white dark:bg-[#1c1c1e] border border-black/[0.06] dark:border-white/[0.08] flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] shrink-0 mt-0.5">
                  <Files className="w-4 h-4" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                    Separat (fiecare extras individual)
                  </div>
                  <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] leading-snug mt-0.5">
                    Trimite fiecare extras ca document A4 separat la imprimantă (1 extras = 1 foaie).
                  </div>
                </div>
              </div>

              <span className="w-8 h-8 rounded-full bg-white dark:bg-[#1c1c1e] border border-black/[0.06] dark:border-white/[0.08] flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] shrink-0">
                <Printer className="w-3.5 h-3.5" aria-hidden="true" />
              </span>
            </div>

            {errorMsg && (
              <div className="pt-1 text-[11.5px] font-medium text-rose-600 dark:text-rose-400">
                {errorMsg}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  const currentItem = items[currentIndex];
  const progressPct = completedAll
    ? 100
    : Math.round(((currentIndex + 1) / items.length) * 100);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 dark:bg-black/70 backdrop-blur-sm p-3 sm:p-5 overscroll-contain"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          clearAutoTimer();
          onClose();
        }
      }}
    >
      <div className="bg-white dark:bg-[#1c1c1e] border border-black/[0.08] dark:border-white/[0.10] rounded-[22px] shadow-2xl w-full max-w-lg flex flex-col overflow-hidden overscroll-contain tabular-nums">
        {/* Header */}
        <div className="px-4 sm:px-5 py-3.5 border-b border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-[15.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
              {completedAll
                ? `Printare finalizată (${items.length} extrase)`
                : `Printare separată — Extrasul ${currentIndex + 1} din ${items.length}`}
            </h2>
            <p className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
              Fiecare extras este trimis ca document individual la imprimantă.
            </p>
          </div>

          <button
            type="button"
            onClick={() => {
              clearAutoTimer();
              onClose();
            }}
            aria-label="Închide coada de printare"
            className="apple-btn-glass w-8 h-8 rounded-full flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] shrink-0 cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Body */}
        <div className="p-4 sm:p-5 space-y-3.5">
          {/* Monochrome Progress Bar */}
          <div className="w-full h-1.5 rounded-full bg-[#e5e5ea] dark:bg-[#2c2c2e] overflow-hidden">
            <div
              style={{ width: `${progressPct}%` }}
              className="h-full bg-[#1d1d1f] dark:bg-[#f5f5f7] transition-[width] duration-200"
            />
          </div>

          {/* Current statement card */}
          {currentItem && !completedAll && (
            <div className="rounded-2xl border border-black/[0.07] dark:border-white/[0.09] bg-[#f8f8fa] dark:bg-[#242426] px-3.5 py-3 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                  {currentItem.bankName || "Extras bancar"} —{" "}
                  {formatStatementPeriodLabel(
                    currentItem.periodStart || null,
                    currentItem.periodEnd || null,
                    currentItem.statementMonth || ""
                  )}
                </span>
                {currentItem.currency && (
                  <span className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-white dark:bg-[#1c1c1e] text-[#3a3a3c] dark:text-[#ebebf5] border border-black/[0.06] dark:border-white/[0.08] shrink-0">
                    {currentItem.currency}
                  </span>
                )}
              </div>
              {currentItem.fileName && (
                <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] truncate">
                  {currentItem.fileName}
                </div>
              )}
              {isLoadingPdf && (
                <div className="pt-1 flex items-center gap-1.5 text-[11.5px] font-medium text-[#3a3a3c] dark:text-[#ebebf5]">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  <span>Se încarcă documentul pentru imprimantă…</span>
                </div>
              )}
              {isAutoWaiting && (
                <div className="pt-1 flex items-center justify-between gap-2 text-[11.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                  <span>Se deschide automat următorul extras…</span>
                  <button
                    type="button"
                    onClick={clearAutoTimer}
                    title="Pauză avansare automată"
                    aria-label="Pauză avansare automată"
                    className="apple-btn-glass w-6 h-6 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer shrink-0"
                  >
                    <Pause className="w-3 h-3" aria-hidden="true" />
                  </button>
                </div>
              )}
              {errorMsg && (
                <div className="pt-1 text-[11.5px] font-medium text-rose-600 dark:text-rose-400">
                  {errorMsg}
                </div>
              )}
            </div>
          )}

          {/* Queue list */}
          <div className="max-h-44 overflow-y-auto rounded-2xl border border-black/[0.06] dark:border-white/[0.08] divide-y divide-black/[0.05] dark:divide-white/[0.06]">
            {items.map((it, idx) => {
              const isDone = completedAll || idx < currentIndex;
              const isCurrent = !completedAll && idx === currentIndex;
              return (
                <div
                  key={it.id}
                  className={`px-3 py-2 flex items-center justify-between gap-2 text-[12px] ${
                    isCurrent
                      ? "bg-black/[0.04] dark:bg-white/[0.07] font-semibold"
                      : ""
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="w-5 text-[#8e8e93] text-[11px] shrink-0">
                      {idx + 1}.
                    </span>
                    <span className="text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                      {it.bankName || "Bancă"} ·{" "}
                      {formatStatementPeriodLabel(
                        it.periodStart || null,
                        it.periodEnd || null,
                        it.statementMonth || ""
                      )}
                    </span>
                    {it.currency && (
                      <span className="text-[10.5px] text-[#6e6e73] dark:text-[#98989d] shrink-0">
                        ({it.currency})
                      </span>
                    )}
                  </div>

                  <span className="text-[11px] shrink-0 text-[#6e6e73] dark:text-[#98989d] inline-flex items-center gap-1">
                    {isDone ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-[#1d1d1f] dark:text-[#f5f5f7]" aria-hidden="true" />
                        <span>Trimis</span>
                      </>
                    ) : isCurrent ? (
                      <span className="text-[#1d1d1f] dark:text-[#f5f5f7]">
                        Activ
                      </span>
                    ) : (
                      <span>Urmează</span>
                    )}
                  </span>
                </div>
              );
            })}
          </div>

          {!completedAll && (
            <label className="flex items-center gap-2 text-[12px] text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={autoAdvance}
                onChange={(e) => {
                  setAutoAdvance(e.target.checked);
                  if (!e.target.checked) clearAutoTimer();
                }}
                className="w-4 h-4 rounded border-slate-300 dark:border-slate-600"
              />
              <span>
                Treci automat la următorul extras după fereastra de printare
              </span>
            </label>
          )}
        </div>

        {/* Footer Actions — Icon-Only Action Buttons */}
        <div className="px-4 sm:px-5 py-2.5 border-t border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between gap-2 bg-[#fafafa]/70 dark:bg-white/[0.02]">
          <button
            type="button"
            onClick={() => {
              clearAutoTimer();
              onClose();
            }}
            title={completedAll ? "Închide" : "Oprește coada de printare"}
            aria-label={completedAll ? "Închide" : "Oprește coada de printare"}
            className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>

          {!completedAll && (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={isLoadingPdf}
                onClick={() => sendIndexToPrint(currentIndex)}
                title="Retrimite extrasul curent la print"
                aria-label="Retrimite extrasul curent la print"
                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer disabled:opacity-50"
              >
                <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
              </button>

              <button
                ref={nextBtnRef}
                type="button"
                disabled={isLoadingPdf}
                onClick={handleAdvanceNext}
                title={
                  currentIndex + 1 < items.length
                    ? `Trimite următorul extras (${currentIndex + 2}/${items.length})`
                    : "Finalizează"
                }
                aria-label={
                  currentIndex + 1 < items.length
                    ? `Trimite următorul extras (${currentIndex + 2}/${items.length})`
                    : "Finalizează"
                }
                className="apple-btn-prominent w-8 h-8 rounded-full inline-flex items-center justify-center text-white cursor-pointer disabled:opacity-50"
              >
                {currentIndex + 1 < items.length ? (
                  <SkipForward className="w-3.5 h-3.5" aria-hidden="true" />
                ) : (
                  <Check className="w-3.5 h-3.5" aria-hidden="true" />
                )}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
