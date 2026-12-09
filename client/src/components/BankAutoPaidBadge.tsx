import { useState } from "react";
import { createPortal } from "react-dom";
import { Landmark } from "lucide-react";
import BankStatementDetailModal from "@/components/BankStatementDetailModal";
import DocumentModalPreview from "@/components/DocumentModalPreview";

export interface BankPaymentMeta {
  statementId: number;
  transactionId: number;
  txDate: string;
  bankName: string;
  amount: number;
  currency: string;
  matchReason?: string;
  autoMarkedPaid?: boolean;
}

function formatIsoRo(iso?: string | null): string {
  if (!iso) return "";
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  return String(iso);
}

export default function BankAutoPaidBadge({
  bankPayment,
  showDate = false,
  prefixLabel,
}: {
  bankPayment?: BankPaymentMeta | null;
  showDate?: boolean;
  prefixLabel?: string;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [previewDoc, setPreviewDoc] = useState<{
    isOpen: boolean;
    title: string;
    pdfUrl: string | null;
    filename?: string;
  }>({
    isOpen: false,
    title: "",
    pdfUrl: null,
  });

  if (!bankPayment) return null;

  const stmtId = Number(bankPayment.statementId || 0);
  const txId = Number(bankPayment.transactionId || 0);

  const roDate = formatIsoRo(bankPayment.txDate);
  const formattedAmt = Number(bankPayment.amount || 0).toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const titleText = [
    bankPayment.autoMarkedPaid
      ? "Bifat automat din extrasul bancar"
      : "Confirmat în extrasul bancar",
    bankPayment.bankName || "",
    roDate ? `la ${roDate}` : "",
    `(${formattedAmt} ${bankPayment.currency || "RON"})`,
    "— Deschide extrasul doveditor",
  ]
    .filter(Boolean)
    .join(" ");

  const label = [
    prefixLabel || "",
    "Din extras",
    showDate && roDate ? roDate : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <>
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (stmtId > 0) {
            setIsOpen(true);
          }
        }}
        title={titleText}
        aria-label={titleText}
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium leading-none tabular-nums whitespace-nowrap bg-black/[0.045] hover:bg-black/[0.08] text-[#3a3a3c] border border-black/[0.09] dark:bg-white/[0.08] dark:hover:bg-white/[0.13] dark:text-[#d1d1d6] dark:border-white/[0.13] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-black/25 dark:focus-visible:ring-white/30 transition-colors cursor-pointer"
      >
        <Landmark className="w-2.5 h-2.5 shrink-0 opacity-75" aria-hidden="true" />
        <span>{label}</span>
      </button>

      {isOpen &&
        stmtId > 0 &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            onClick={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <BankStatementDetailModal
              statementId={stmtId}
              highlightTransactionId={txId > 0 ? txId : null}
              onClose={() => setIsOpen(false)}
              onOpenPdf={(doc) =>
                setPreviewDoc({
                  isOpen: true,
                  title: doc.title,
                  pdfUrl: doc.pdfUrl,
                  filename: doc.filename,
                })
              }
            />
            {previewDoc.isOpen && (
              <DocumentModalPreview
                isOpen={previewDoc.isOpen}
                onClose={() =>
                  setPreviewDoc((p) => ({ ...p, isOpen: false, pdfUrl: null }))
                }
                title={previewDoc.title}
                pdfUrl={previewDoc.pdfUrl}
                filename={previewDoc.filename}
                type="invoice"
              />
            )}
          </div>,
          document.body
        )}
    </>
  );
}
