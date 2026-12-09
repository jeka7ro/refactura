import { useEffect, useRef, useState, useCallback } from "react";
import { createPortal } from "react-dom";
import {
  Loader2,
  AlertTriangle,
  RefreshCw,
  Download,
  Share2,
  ZoomIn,
  ZoomOut,
  Maximize2,
  X,
  FileText,
} from "lucide-react";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

// Polyfill Promise.withResolvers for older iOS 16 / early iOS 17 Safari & PWA WebViews
if (typeof Promise !== "undefined" && typeof (Promise as any).withResolvers !== "function") {
  (Promise as any).withResolvers = function <T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: any) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}

let pdfjsPromise: Promise<typeof import("pdfjs-dist")> | null = null;
function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import("pdfjs-dist").then((mod) => {
      mod.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
      return mod;
    });
  }
  return pdfjsPromise;
}

export function buildAuthenticatedPdfFetchInit(rawUrl: string): {
  url: string;
  headers: Record<string, string>;
} {
  let finalUrl = rawUrl;
  const headers: Record<string, string> = {};

  try {
    if (typeof window !== "undefined") {
      const authToken = localStorage.getItem("authToken");
      if (authToken) {
        headers["Authorization"] = `Bearer ${authToken}`;
      }
      if (!finalUrl.includes("accountantToken=")) {
        for (let i = 0; i < sessionStorage.length; i++) {
          const k = sessionStorage.key(i);
          if (k && k.startsWith("smart_invoice_accountant_session")) {
            const v = sessionStorage.getItem(k);
            if (v) {
              const sep = finalUrl.includes("?") ? "&" : "?";
              finalUrl = `${finalUrl}${sep}accountantToken=${encodeURIComponent(v)}`;
              break;
            }
          }
        }
      }
      const m = finalUrl.match(/[?&]accountantToken=([^&]+)/);
      if (m && m[1]) {
        headers["x-accountant-token"] = decodeURIComponent(m[1]);
      }
    }
  } catch {
    /* ignore storage restrictions */
  }

  return { url: finalUrl, headers };
}

interface PdfCanvasStageProps {
  blob: Blob | null;
  zoom: number;
  onPageCount?: (count: number) => void;
  maxHeightClass?: string;
}

function PdfCanvasStage({
  blob,
  zoom,
  onPageCount,
  maxHeightClass,
}: PdfCanvasStageProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [pageCount, setPageCount] = useState<number>(0);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [rendering, setRendering] = useState<boolean>(false);
  const [containerWidth, setContainerWidth] = useState<number>(0);
  const pdfDocRef = useRef<any>(null);
  const canvasRefs = useRef<Array<HTMLCanvasElement | null>>([]);
  const onPageCountRef = useRef(onPageCount);
  onPageCountRef.current = onPageCount;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const w = Math.floor(el.clientWidth);
      if (w > 0) setContainerWidth(w);
    };
    measure();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    } else {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
  }, []);

  useEffect(() => {
    if (!blob) {
      setPageCount(0);
      return;
    }
    let cancelled = false;
    let loadedDoc: any = null;
    setRendering(true);
    setRenderError(null);

    (async () => {
      try {
        const pdfjs = await loadPdfJs();
        const arrayBuf = await blob.arrayBuffer();
        if (cancelled) return;
        const loadingTask = pdfjs.getDocument({
          data: new Uint8Array(arrayBuf),
        });
        loadedDoc = await loadingTask.promise;
        if (cancelled) {
          loadedDoc.destroy?.();
          return;
        }
        pdfDocRef.current = loadedDoc;
        const num = loadedDoc.numPages || 1;
        setPageCount(num);
        onPageCountRef.current?.(num);
      } catch (err: any) {
        if (!cancelled) {
          setRenderError(
            err?.message || "Fișierul PDF nu a putut fi randat pe acest dispozitiv."
          );
          setRendering(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      pdfDocRef.current = null;
      if (loadedDoc) {
        try {
          loadedDoc.destroy?.();
        } catch {
          /* ignore */
        }
      }
    };
  }, [blob]);

  useEffect(() => {
    const doc = pdfDocRef.current;
    if (!doc || pageCount === 0 || containerWidth <= 0) return;

    let cancelled = false;
    const activeTasks: any[] = [];
    setRendering(true);

    (async () => {
      try {
        const dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 2 : 2, 3);
        const horizontalPad = 10; // 5px left + 5px right
        const baseTargetWidth = Math.max(240, containerWidth - horizontalPad) * zoom;

        for (let pageNum = 1; pageNum <= pageCount; pageNum++) {
          if (cancelled) break;
          const canvas = canvasRefs.current[pageNum - 1];
          if (!canvas) continue;
          const page = await doc.getPage(pageNum);
          if (cancelled) break;

          const unscaledVp = page.getViewport({ scale: 1 });
          const cssScale = baseTargetWidth / Math.max(1, unscaledVp.width);
          const cssVp = page.getViewport({ scale: cssScale });
          const hiDpiVp = page.getViewport({ scale: cssScale * dpr });

          canvas.width = Math.floor(hiDpiVp.width);
          canvas.height = Math.floor(hiDpiVp.height);
          canvas.style.width = `${Math.floor(cssVp.width)}px`;
          canvas.style.height = `${Math.floor(cssVp.height)}px`;

          const ctx = canvas.getContext("2d", { alpha: false });
          if (!ctx) continue;
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, canvas.width, canvas.height);

          const task = page.render({
            canvasContext: ctx,
            canvas,
            viewport: hiDpiVp,
          });
          activeTasks.push(task);
          await task.promise;
        }
      } catch (err: any) {
        if (!cancelled && err?.name !== "RenderingCancelledException") {
          setRenderError(err?.message || "Eroare la afișarea paginii PDF.");
        }
      } finally {
        if (!cancelled) setRendering(false);
      }
    })();

    return () => {
      cancelled = true;
      for (const t of activeTasks) {
        try {
          t?.cancel?.();
        } catch {
          /* ignore */
        }
      }
    };
  }, [pageCount, containerWidth, zoom]);

  return (
    <div
      ref={containerRef}
      className={`relative w-full overflow-auto overscroll-contain bg-[#ebebf0] dark:bg-[#0d0d0f] px-1 py-2 ${
        maxHeightClass || "flex-1 h-full"
      }`}
      style={{ WebkitOverflowScrolling: "touch" }}
    >
      {rendering && pageCount === 0 && !renderError && (
        <div className="py-20 flex flex-col items-center justify-center gap-2.5 text-[#636366] dark:text-[#98989d]">
          <Loader2 className="w-7 h-7 animate-spin text-[#1d1d1f] dark:text-white" />
          <span className="text-[12.5px] font-medium">Se pregătește documentul…</span>
        </div>
      )}

      {renderError && (
        <div className="py-16 px-4 flex flex-col items-center justify-center gap-2 text-center">
          <AlertTriangle className="w-8 h-8 text-amber-500" />
          <p className="text-[13px] font-semibold text-[#1d1d1f] dark:text-white">
            Previzualizarea nu a putut fi generată
          </p>
          <p className="text-[12px] text-[#636366] dark:text-[#98989d] max-w-xs">
            {renderError}
          </p>
        </div>
      )}

      {!renderError && pageCount > 0 && (
        <div
          className={`flex flex-col ${
            zoom > 1.01 ? "items-start" : "items-center"
          } gap-3 min-w-0`}
        >
          {Array.from({ length: pageCount }).map((_, idx) => (
            <div
              key={idx}
              className="relative bg-white rounded-[10px] shadow-[0_2px_12px_rgba(0,0,0,0.10)] dark:shadow-[0_4px_20px_rgba(0,0,0,0.55)] overflow-hidden shrink-0"
            >
              <canvas
                ref={(el) => {
                  canvasRefs.current[idx] = el;
                }}
                className="block bg-white"
              />
              {pageCount > 1 && (
                <span className="absolute bottom-2 right-2 px-2 py-0.5 rounded-full bg-black/55 backdrop-blur-md text-white text-[10.5px] font-semibold font-sans tabular-nums pointer-events-none">
                  {idx + 1} / {pageCount}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export interface MobilePdfQuickLookSheetProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  blob?: Blob | null;
  pdfUrl?: string | null;
  filename?: string;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  onDownload?: () => void;
}

export function MobilePdfQuickLookSheet({
  isOpen,
  onClose,
  title,
  blob: externalBlob,
  pdfUrl,
  filename = "Document.pdf",
  loading: externalLoading,
  error: externalError,
  onRetry,
  onDownload,
}: MobilePdfQuickLookSheetProps) {
  const [internalBlob, setInternalBlob] = useState<Blob | null>(null);
  const [internalLoading, setInternalLoading] = useState(false);
  const [internalError, setInternalError] = useState<string | null>(null);
  const [zoom, setZoom] = useState<number>(1);
  const [pageCount, setPageCount] = useState<number>(0);

  const activeBlob = externalBlob ?? internalBlob;
  const isLoading = externalLoading ?? internalLoading;
  const activeError = externalError ?? internalError;

  const fetchInternalPdf = useCallback(async () => {
    if (!pdfUrl || externalBlob !== undefined) return;
    setInternalLoading(true);
    setInternalError(null);
    try {
      const cleanUrl = pdfUrl.split("#")[0];
      const { url, headers } = buildAuthenticatedPdfFetchInit(cleanUrl);
      const res = await fetch(url, { credentials: "include", headers });
      if (!res.ok) {
        let msg = `Documentul nu a putut fi descărcat (${res.status})`;
        try {
          const j = await res.json();
          if (j?.error) msg = j.error;
        } catch {
          /* ignore */
        }
        throw new Error(msg);
      }
      const b = await res.blob();
      setInternalBlob(b);
    } catch (e: any) {
      setInternalError(e?.message || "Eroare la încărcarea fișierului PDF.");
    } finally {
      setInternalLoading(false);
    }
  }, [pdfUrl, externalBlob]);

  useEffect(() => {
    if (!isOpen) {
      setZoom(1);
      setPageCount(0);
      return;
    }
    if (externalBlob === undefined && pdfUrl) {
      fetchInternalPdf();
    }
  }, [isOpen, pdfUrl, externalBlob, fetchInternalPdf]);

  useEffect(() => {
    if (!isOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKey);
    };
  }, [isOpen, onClose]);

  if (!isOpen || typeof document === "undefined") return null;

  const safeFilename = filename.toLowerCase().endsWith(".pdf")
    ? filename
    : `${filename}.pdf`;

  const handleDownloadClick = () => {
    if (onDownload) {
      onDownload();
      return;
    }
    if (activeBlob) {
      const u = URL.createObjectURL(activeBlob);
      const a = document.createElement("a");
      a.href = u;
      a.download = safeFilename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(u);
    } else if (pdfUrl) {
      window.open(pdfUrl.split("#")[0], "_blank");
    }
  };

  const canNativeShare =
    typeof navigator !== "undefined" && typeof navigator.share === "function";

  const handleNativeShare = async () => {
    if (!activeBlob || typeof navigator === "undefined" || !navigator.share) {
      handleDownloadClick();
      return;
    }
    try {
      const file = new File([activeBlob], safeFilename, {
        type: "application/pdf",
      });
      if (
        typeof navigator.canShare === "function" &&
        navigator.canShare({ files: [file] })
      ) {
        await navigator.share({
          files: [file],
          title,
        });
        return;
      }
    } catch (err: any) {
      if (err?.name === "AbortError") return;
    }
    handleDownloadClick();
  };

  return createPortal(
    <div
      data-testid="mobile-pdf-quicklook"
      data-slot="dialog-content"
      data-state="open"
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      style={{
        bottom: "calc(0px - var(--ios-pwa-chin-fix, 0px))",
      }}
      className="fixed top-0 left-0 right-0 z-[70] flex flex-col app-shell-height w-full bg-[#ebebf0] dark:bg-[#0d0d0f] overscroll-contain select-none"
    >
      {/* iOS Quick Look Top Safe-Area Liquid Glass Navigation Bar */}
      <div
        className="shrink-0 bg-white/88 dark:bg-[#1c1c1e]/90 backdrop-blur-2xl backdrop-saturate-150 border-b border-black/[0.07] dark:border-white/[0.10] px-3 pb-2.5 flex items-center justify-between gap-2 z-20"
        style={{
          paddingTop: "calc(env(safe-area-inset-top, 0px) + 14px)",
        }}
      >
        <button
          type="button"
          onClick={onClose}
          title="Închide"
          aria-label="Închide fereastra"
          className="apple-btn-glass w-9 h-9 rounded-full shrink-0 inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>

        <div className="min-w-0 flex-1 text-center px-1">
          <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
            {title}
          </div>
          {pageCount > 0 && (
            <div className="text-[10.5px] font-medium text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums">
              {pageCount} {pageCount === 1 ? "pagină" : "pagini"} · PDF
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {canNativeShare && (
            <button
              type="button"
              onClick={handleNativeShare}
              disabled={isLoading || Boolean(activeError) || !activeBlob}
              title="Partajează sau salvează în Fișiere"
              aria-label="Partajează PDF"
              className="apple-btn-glass w-9 h-9 rounded-full shrink-0 inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer disabled:opacity-45 touch-manipulation"
            >
              <Share2 className="w-4 h-4" aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            onClick={handleDownloadClick}
            disabled={isLoading || Boolean(activeError)}
            title="Descarcă PDF"
            aria-label="Descarcă PDF"
            className="apple-btn-glass w-9 h-9 rounded-full shrink-0 inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer disabled:opacity-45 touch-manipulation"
          >
            <Download className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* PDF Stage */}
      <div className="flex-1 min-h-0 relative flex flex-col">
        {isLoading && !activeBlob && (
          <div className="flex-1 flex flex-col items-center justify-center gap-2.5 text-[#636366] dark:text-[#98989d]">
            <Loader2 className="w-7 h-7 animate-spin text-[#1d1d1f] dark:text-white" />
            <span className="text-[12.5px] font-medium">Se încarcă documentul…</span>
          </div>
        )}

        {activeError && (
          <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center">
            <AlertTriangle className="w-9 h-9 text-amber-500" />
            <p className="text-[14px] font-semibold text-[#1d1d1f] dark:text-white">
              Nu s-a putut deschide documentul
            </p>
            <p className="text-[12px] text-[#636366] dark:text-[#98989d] max-w-xs">
              {activeError}
            </p>
            {(onRetry || pdfUrl) && (
              <button
                type="button"
                onClick={() => (onRetry ? onRetry() : fetchInternalPdf())}
                title="Reîncearcă"
                aria-label="Reîncearcă"
                className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-white cursor-pointer touch-manipulation"
              >
                <RefreshCw className="w-4 h-4" aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        {activeBlob && !activeError && (
          <PdfCanvasStage
            blob={activeBlob}
            zoom={zoom}
            onPageCount={setPageCount}
          />
        )}

        {/* Floating Bottom iOS Liquid Glass Zoom Capsule */}
        {activeBlob && !activeError && (
          <div
            className="pointer-events-none fixed left-0 right-0 flex justify-center z-30"
            style={{
              bottom:
                "calc(max(12px, env(safe-area-inset-bottom, 0px) - 16px) - var(--ios-pwa-chin-fix, 0px))",
            }}
          >
            <div className="pointer-events-auto inline-flex items-center gap-1 px-2 py-1 rounded-full bg-white/85 dark:bg-[#1c1c1e]/88 backdrop-blur-2xl backdrop-saturate-150 border border-black/[0.08] dark:border-white/[0.14] shadow-[0_8px_24px_rgba(0,0,0,0.16)]">
              <button
                type="button"
                onClick={() =>
                  setZoom((z) => Math.max(1, Number((z - 0.35).toFixed(2))))
                }
                disabled={zoom <= 1.01}
                title="Micșorează"
                aria-label="Micșorează"
                className="w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] disabled:opacity-35 cursor-pointer touch-manipulation"
              >
                <ZoomOut className="w-4 h-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => setZoom(1)}
                title="Potrivește pe ecran (100%)"
                aria-label="Potrivește pe ecran"
                className="px-2 h-7 rounded-full text-[11.5px] font-semibold font-sans tabular-nums text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                onClick={() =>
                  setZoom((z) => Math.min(2.4, Number((z + 0.35).toFixed(2))))
                }
                disabled={zoom >= 2.39}
                title="Mărește"
                aria-label="Mărește"
                className="w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] disabled:opacity-35 cursor-pointer touch-manipulation"
              >
                <ZoomIn className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}

/**
 * Inline Mobile PDF Viewer used on InvoiceDetail, EmittedInvoiceDetail, ReInvoiceDetail, and ContractDetail
 * strictly on mobile screens (< 768px) to replace clipped 780px-wide desktop iframes.
 */
export function MobileInlinePdfPreview({
  pdfUrl,
  title,
  filename = "Document.pdf",
}: {
  pdfUrl: string;
  title: string;
  filename?: string;
}) {
  const [blob, setBlob] = useState<Blob | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [fullScreenOpen, setFullScreenOpen] = useState<boolean>(false);
  const [pageCount, setPageCount] = useState<number>(0);

  const loadPdf = useCallback(async () => {
    if (!pdfUrl) return;
    setLoading(true);
    setError(null);
    try {
      const cleanUrl = pdfUrl.split("#")[0];
      const { url, headers } = buildAuthenticatedPdfFetchInit(cleanUrl);
      const res = await fetch(url, { credentials: "include", headers });
      if (!res.ok) {
        throw new Error(`Document indisponibil (${res.status})`);
      }
      const b = await res.blob();
      setBlob(b);
    } catch (e: any) {
      setError(e?.message || "Nu s-a putut încărca PDF-ul.");
    } finally {
      setLoading(false);
    }
  }, [pdfUrl]);

  useEffect(() => {
    loadPdf();
  }, [loadPdf]);

  return (
    <div data-testid="mobile-inline-pdf" className="w-full min-w-0 flex flex-col">
      <div className="flex items-center justify-between px-3 py-2 bg-[#f5f5f7] dark:bg-[#1c1c1e] border-b border-black/[0.06] dark:border-white/[0.08]">
        <div className="flex items-center gap-1.5 min-w-0 text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums">
          <FileText className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">
            {pageCount > 0
              ? `${pageCount} ${pageCount === 1 ? "pagină" : "pagini"} · A4 adaptat la ecran`
              : "Previzualizare PDF"}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setFullScreenOpen(true)}
          disabled={!blob}
          title="Deschide pe tot ecranul (Quick Look)"
          aria-label="Deschide PDF pe tot ecranul"
          className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] disabled:opacity-45 cursor-pointer touch-manipulation shrink-0"
        >
          <Maximize2 className="w-3.5 h-3.5" aria-hidden="true" />
        </button>
      </div>

      {loading && !blob && (
        <div className="py-16 flex flex-col items-center justify-center gap-2 bg-[#ebebf0] dark:bg-[#0d0d0f] text-[#636366] dark:text-[#98989d]">
          <Loader2 className="w-6 h-6 animate-spin text-[#1d1d1f] dark:text-white" />
          <span className="text-[12px] font-medium">Se încarcă PDF-ul…</span>
        </div>
      )}

      {error && (
        <div className="py-12 px-4 flex flex-col items-center justify-center gap-2.5 text-center bg-[#ebebf0] dark:bg-[#0d0d0f]">
          <AlertTriangle className="w-7 h-7 text-amber-500" />
          <p className="text-[12.5px] font-medium text-[#636366] dark:text-[#98989d]">
            {error}
          </p>
          <button
            type="button"
            onClick={loadPdf}
            title="Reîncearcă"
            aria-label="Reîncearcă"
            className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-white cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {blob && !error && (
        <div
          onClick={() => setFullScreenOpen(true)}
          className="cursor-pointer"
        >
          <PdfCanvasStage
            blob={blob}
            zoom={1}
            onPageCount={setPageCount}
            maxHeightClass="max-h-[72dvh]"
          />
        </div>
      )}

      <MobilePdfQuickLookSheet
        isOpen={fullScreenOpen}
        onClose={() => setFullScreenOpen(false)}
        title={title}
        blob={blob}
        pdfUrl={pdfUrl}
        filename={filename}
      />
    </div>
  );
}
