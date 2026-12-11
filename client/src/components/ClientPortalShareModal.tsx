import { useEffect, useMemo, useState } from "react";
import {
  Check,
  Copy,
  ExternalLink,
  Loader2,
  MessageCircle,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { WhatsappSendModal } from "@/components/WhatsappSendModal";

export interface ClientPortalShareTarget {
  id?: number | null;
  name: string;
  cui?: string | null;
  email?: string | null;
  phone?: string | null;
}

export interface ClientPortalShareModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  client: ClientPortalShareTarget | null;
  focusInvoiceId?: number;
  focusProformaId?: number;
  focusDocKey?: string;
}

interface PortalLinkData {
  id: number;
  tenantId: number;
  clientId: number | null;
  clientName: string;
  clientCUI: string | null;
  clientEmail: string | null;
  clientPhone: string | null;
  token: string;
  urlPath: string;
  isEnabled: boolean;
  allowXmlDownload: boolean;
  accessCount: number;
  lastAccessedAt: string | null;
}

function formatDateTimeRo(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleString("ro-RO", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function ClientPortalShareModal({
  open,
  onOpenChange,
  client,
  focusInvoiceId,
  focusProformaId,
  focusDocKey,
}: ClientPortalShareModalProps) {
  const portalApi = (trpc as any).clientPortal;

  const [linkRecord, setLinkRecord] = useState<PortalLinkData | null>(null);
  const [copied, setCopied] = useState<boolean>(false);
  const [confirmRegenerate, setConfirmRegenerate] = useState<boolean>(false);
  const [whatsappOpen, setWhatsappOpen] = useState<boolean>(false);

  const getOrCreateMut = portalApi.getOrCreateLink.useMutation({
    onSuccess: (res: PortalLinkData) => {
      setLinkRecord(res);
      setConfirmRegenerate(false);
    },
    onError: (err: any) => {
      toast.error(
        err?.message || "Nu s-a putut genera link-ul pentru Portalul Client."
      );
    },
  });

  const toggleLinkMut = portalApi.toggleLink.useMutation({
    onSuccess: (res: PortalLinkData) => {
      setLinkRecord(res);
      toast.success(
        res.isEnabled
          ? "Setările Portalului Client au fost actualizate."
          : "Accesul la Portalul Client a fost dezactivat."
      );
    },
    onError: (err: any) => {
      toast.error(
        err?.message || "Nu s-a putut actualiza starea portalului client."
      );
    },
  });

  const regenerateMut = portalApi.regenerateLink.useMutation({
    onSuccess: (res: PortalLinkData) => {
      setLinkRecord(res);
      setConfirmRegenerate(false);
      toast.success(
        "Link-ul securizat a fost regenerat. Link-ul anterior a fost invalidat."
      );
    },
    onError: (err: any) => {
      toast.error(err?.message || "Nu s-a putut regenera token-ul portalului.");
    },
  });

  useEffect(() => {
    if (!open || !client?.name?.trim()) {
      setConfirmRegenerate(false);
      return;
    }
    setLinkRecord(null);
    getOrCreateMut.mutate({
      clientId: client.id && client.id > 0 ? client.id : null,
      clientName: client.name.trim(),
      clientCUI: client.cui?.trim() || null,
      clientEmail: client.email?.trim() || null,
      clientPhone: client.phone?.trim() || null,
    });
  }, [
    open,
    client?.id,
    client?.name,
    client?.cui,
    client?.email,
    client?.phone,
  ]);

  const fullPortalUrl = useMemo(() => {
    if (!linkRecord?.urlPath) return "";
    const origin =
      typeof window !== "undefined"
        ? window.location.origin
        : "https://facturaspv.ro";
    const params = new URLSearchParams();
    if (focusDocKey && focusDocKey.trim()) {
      params.set("doc", focusDocKey.trim());
    } else if (focusInvoiceId && focusInvoiceId > 0) {
      params.set("invoice", String(focusInvoiceId));
    }
    if (focusProformaId && focusProformaId > 0) {
      params.set("proforma", String(focusProformaId));
    }
    const qs = params.toString();
    return `${origin}${linkRecord.urlPath}${qs ? `?${qs}` : ""}`;
  }, [linkRecord?.urlPath, focusInvoiceId, focusProformaId, focusDocKey]);

  const handleCopyUrl = async () => {
    if (!fullPortalUrl) return;
    let copiedOk = false;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(fullPortalUrl);
        copiedOk = true;
      }
    } catch {
      copiedOk = false;
    }
    if (!copiedOk && typeof document !== "undefined") {
      try {
        const ta = document.createElement("textarea");
        ta.value = fullPortalUrl;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.top = "-9999px";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        copiedOk = document.execCommand("copy");
        document.body.removeChild(ta);
      } catch {
        copiedOk = false;
      }
    }
    if (copiedOk) {
      setCopied(true);
      toast.success("Link-ul Portalului Client a fost copiat.");
      setTimeout(() => setCopied(false), 1800);
    } else {
      toast.error("Nu s-a putut copia link-ul în clipboard.");
    }
  };

  const handleOpenInNewTab = () => {
    if (!fullPortalUrl || typeof window === "undefined") return;
    window.open(fullPortalUrl, "_blank", "noopener,noreferrer");
  };

  const handleShareOnWhatsapp = () => {
    // Follow Apple HIG `sheets.md`: close current sheet before opening WhatsApp sheet
    onOpenChange(false);
    setWhatsappOpen(true);
  };

  const lastVisitedLabel = formatDateTimeRo(linkRecord?.lastAccessedAt);

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="w-[94vw] sm:max-w-[600px] max-h-[90vh] overflow-y-auto overscroll-contain p-0 gap-0 bg-[#f5f5f7] dark:bg-[#141416] border border-black/[0.08] dark:border-white/[0.1] rounded-2xl font-sans tabular-nums">
          {/* Header */}
          <div className="p-4 sm:p-5 bg-white dark:bg-[#1c1c1e] border-b border-black/[0.06] dark:border-white/[0.08]">
            <DialogHeader className="text-left">
              <DialogTitle className="text-[17px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] flex items-center gap-2">
                <ShieldCheck
                  className="w-5 h-5 shrink-0"
                  style={{ color: "var(--tenant-theme-color, #0071e3)" }}
                />
                <span>Portal Client Self-Service</span>
              </DialogTitle>
              <DialogDescription className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
                Link unic securizat pentru{" "}
                <strong className="text-[#1d1d1f] dark:text-[#f5f5f7]">
                  {client?.name || "client"}
                </strong>
                {client?.cui ? ` (${client.cui})` : ""} — facturi PDF, XML
                e-Factura și plată rapidă prin QR bancar sau card.
              </DialogDescription>
            </DialogHeader>
          </div>

          <div className="p-4 sm:p-5 space-y-3.5">
            {getOrCreateMut.isPending && !linkRecord ? (
              <div className="apple-surface py-10 flex flex-col items-center justify-center gap-2.5 text-[#6e6e73] dark:text-[#98989d]">
                <Loader2 className="w-6 h-6 animate-spin text-[#0071e3]" />
                <span className="text-[12.5px] font-medium">
                  Se pregătește link-ul securizat al clientului…
                </span>
              </div>
            ) : linkRecord ? (
              <>
                {/* Live URL Input + Circular Icon-Only Action Buttons */}
                <div className="apple-surface p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                      Link direct Portal Client
                    </span>
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#3a3a3c] dark:text-[#d1d1d6] font-sans tabular-nums">
                      Accesat de {linkRecord.accessCount}{" "}
                      {linkRecord.accessCount === 1 ? "oară" : "ori"}
                      {lastVisitedLabel ? ` · ${lastVisitedLabel}` : ""}
                    </span>
                  </div>

                  <div className="flex items-center gap-2 min-w-0">
                    <input
                      type="text"
                      readOnly
                      value={fullPortalUrl}
                      onFocus={(e) => e.currentTarget.select()}
                      aria-label="Link Portal Client"
                      className="apple-input flex-1 min-w-0 h-10 px-3.5 text-[16px] md:text-[13px] font-sans tabular-nums text-[#1d1d1f] dark:text-[#f5f5f7] touch-manipulation"
                    />

                    {/* Circular icon-only buttons (Copy, Open, WhatsApp, Regenerate) */}
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={handleCopyUrl}
                        title="Copiază link-ul portalului"
                        aria-label="Copiază link-ul portalului"
                        className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                      >
                        {copied ? (
                          <Check className="w-4 h-4 text-emerald-600" />
                        ) : (
                          <Copy className="w-4 h-4" />
                        )}
                      </button>

                      <button
                        type="button"
                        disabled={!linkRecord.isEnabled}
                        onClick={handleOpenInNewTab}
                        title="Deschide portalul în filă nouă"
                        aria-label="Deschide portalul în filă nouă"
                        className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] disabled:opacity-45 cursor-pointer touch-manipulation"
                      >
                        <ExternalLink className="w-4 h-4" />
                      </button>

                      <button
                        type="button"
                        disabled={!linkRecord.isEnabled}
                        onClick={handleShareOnWhatsapp}
                        title="Trimite link-ul portalului pe WhatsApp"
                        aria-label="Trimite link-ul portalului pe WhatsApp"
                        className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-emerald-600 dark:text-emerald-400 disabled:opacity-45 cursor-pointer touch-manipulation"
                      >
                        <MessageCircle className="w-4 h-4" />
                      </button>

                      <button
                        type="button"
                        disabled={regenerateMut.isPending}
                        onClick={() =>
                          setConfirmRegenerate((prev) => !prev)
                        }
                        title="Regenerează token-ul de securitate"
                        aria-label="Regenerează token-ul de securitate"
                        className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                      >
                        <RefreshCw
                          className={`w-4 h-4 ${regenerateMut.isPending ? "animate-spin" : ""}`}
                        />
                      </button>
                    </div>
                  </div>

                  {/* Inline Regeneration Confirmation Card */}
                  {confirmRegenerate && (
                    <div className="rounded-xl bg-amber-500/[0.1] dark:bg-amber-500/[0.16] border border-amber-500/25 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                      <p className="text-[12px] text-[#1d1d1f] dark:text-[#f5f5f7]">
                        Regenerarea creează un token nou și dezactivează
                        instantaneu link-ul trimis anterior clientului.
                      </p>
                      <div className="flex items-center justify-end gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => setConfirmRegenerate(false)}
                          className="apple-btn-glass h-8 px-3 rounded-full text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                        >
                          Renunță
                        </button>
                        <button
                          type="button"
                          disabled={regenerateMut.isPending}
                          onClick={() =>
                            regenerateMut.mutate({ linkId: linkRecord.id })
                          }
                          className="h-8 px-3.5 rounded-full text-[12px] font-semibold bg-amber-600 hover:bg-amber-700 text-white inline-flex items-center gap-1.5 cursor-pointer touch-manipulation"
                        >
                          {regenerateMut.isPending && (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          )}
                          <span>Regenerează</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Access & Security Toggles */}
                <div className="apple-surface divide-y divide-black/[0.05] dark:divide-white/[0.07]">
                  <div className="p-3.5 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                        Acces Portal Client activ
                      </div>
                      <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                        Dezactivează oricând pentru a suspenda temporar accesul
                        pe acest link.
                      </div>
                    </div>
                    <Switch
                      checked={linkRecord.isEnabled}
                      disabled={toggleLinkMut.isPending}
                      onCheckedChange={(checked) =>
                        toggleLinkMut.mutate({
                          linkId: linkRecord.id,
                          isEnabled: checked,
                          allowXmlDownload: linkRecord.allowXmlDownload,
                        })
                      }
                    />
                  </div>

                  <div className="p-3.5 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                        Permite descărcarea XML e-Factura (UBL 2.1)
                      </div>
                      <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                        Util pentru contabilitatea clientului și importul direct
                        în SAGA / ERP.
                      </div>
                    </div>
                    <Switch
                      checked={linkRecord.allowXmlDownload}
                      disabled={toggleLinkMut.isPending || !linkRecord.isEnabled}
                      onCheckedChange={(checked) =>
                        toggleLinkMut.mutate({
                          linkId: linkRecord.id,
                          isEnabled: linkRecord.isEnabled,
                          allowXmlDownload: checked,
                        })
                      }
                    />
                  </div>
                </div>
              </>
            ) : null}

            <DialogFooter className="pt-1">
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="apple-btn-glass h-9 px-5 rounded-full text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
              >
                Închide
              </button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>

      {/* Connected 1-Click WhatsApp Modal for sending the Portal Link */}
      {client && (
        <WhatsappSendModal
          open={whatsappOpen}
          onOpenChange={setWhatsappOpen}
          docType={
            focusInvoiceId
              ? "invoice"
              : focusProformaId
                ? "proforma"
                : "portal"
          }
          docId={focusInvoiceId || focusProformaId}
          clientId={client.id ?? linkRecord?.clientId ?? null}
          clientName={client.name}
          clientCUI={client.cui ?? linkRecord?.clientCUI ?? null}
          defaultPhone={client.phone ?? linkRecord?.clientPhone ?? null}
          defaultTemplate={
            focusInvoiceId || focusProformaId ? "new_invoice" : "portal_access"
          }
        />
      )}
    </>
  );
}

export default ClientPortalShareModal;
