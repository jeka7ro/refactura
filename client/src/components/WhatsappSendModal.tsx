import { useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  ExternalLink,
  Loader2,
  MessageCircle,
  Send,
  Settings2,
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

export type WhatsappDocType = "invoice" | "proforma" | "portal";

export type WhatsappTemplateKind =
  | "new_invoice"
  | "due_reminder"
  | "overdue_reminder"
  | "portal_access";

export type WhatsappDeliveryMode = "wa_link" | "ultramsg_api";

export interface WhatsappSendModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  docType: WhatsappDocType;
  docId?: number;
  docNumber?: string;
  clientId?: number | null;
  clientName: string;
  clientCUI?: string | null;
  defaultPhone?: string | null;
  defaultTemplate?: WhatsappTemplateKind;
}

const TEMPLATE_OPTIONS: Array<{
  value: WhatsappTemplateKind;
  label: string;
}> = [
  { value: "new_invoice", label: "Factură nouă" },
  { value: "due_reminder", label: "Memento scadență" },
  { value: "overdue_reminder", label: "Scadență depășită" },
  { value: "portal_access", label: "Portal Client" },
];

function normalizePhoneClientSide(raw?: string | null): string {
  if (!raw) return "";
  let cleaned = String(raw)
    .trim()
    .replace(/[\s\-().\u00A0]+/g, "");
  if (!cleaned) return "";

  const hadIntl = cleaned.startsWith("+") || cleaned.startsWith("00");
  if (cleaned.startsWith("+")) {
    cleaned = cleaned.slice(1);
  } else if (cleaned.startsWith("00")) {
    cleaned = cleaned.slice(2);
  }
  const digits = cleaned.replace(/\D/g, "");
  if (!digits) return "";
  if (/^400[237]\d{8}$/.test(digits)) {
    return `40${digits.slice(3)}`;
  }
  if (!hadIntl && /^0[237]\d{8}$/.test(digits)) {
    return `40${digits.slice(1)}`;
  }
  if (!hadIntl && /^7\d{8}$/.test(digits)) {
    return `40${digits}`;
  }
  return digits;
}

export function WhatsappSendModal({
  open,
  onOpenChange,
  docType,
  docId,
  docNumber,
  clientId,
  clientName,
  clientCUI,
  defaultPhone,
  defaultTemplate,
}: WhatsappSendModalProps) {
  const waApi = (trpc as any).whatsappBilling;
  const utils = trpc.useUtils();

  const resolvedInitialTemplate: WhatsappTemplateKind =
    defaultTemplate ||
    (docType === "portal" ? "portal_access" : "new_invoice");

  const [selectedTemplate, setSelectedTemplate] =
    useState<WhatsappTemplateKind>(resolvedInitialTemplate);
  const [phoneInput, setPhoneInput] = useState<string>(defaultPhone || "");
  const [phoneTouched, setPhoneTouched] = useState<boolean>(false);
  const [messageBody, setMessageBody] = useState<string>("");
  const [messageTouched, setMessageTouched] = useState<boolean>(false);
  const [deliveryMode, setDeliveryMode] =
    useState<WhatsappDeliveryMode>("wa_link");

  // Collapsible UltraMsg API Settings state
  const [apiSettingsOpen, setApiSettingsOpen] = useState<boolean>(false);
  const [apiInstanceId, setApiInstanceId] = useState<string>("");
  const [apiTokenInput, setApiTokenInput] = useState<string>("");
  const [apiAutoOverdue, setApiAutoOverdue] = useState<boolean>(false);

  const origin =
    typeof window !== "undefined"
      ? window.location.origin
      : "https://facturaspv.ro";

  // Reset local form flags whenever modal opens for a target
  useEffect(() => {
    if (open) {
      const initTpl =
        defaultTemplate ||
        (docType === "portal" ? "portal_access" : "new_invoice");
      setSelectedTemplate(initTpl);
      setPhoneInput(defaultPhone || "");
      setPhoneTouched(false);
      setMessageBody("");
      setMessageTouched(false);
    }
  }, [open, docType, docId, clientId, clientName, defaultPhone, defaultTemplate]);

  const payloadQuery = waApi.preparePayload.useQuery(
    {
      docType,
      docId: docId && docId > 0 ? docId : undefined,
      templateKind: resolvedInitialTemplate,
      clientId: clientId ?? null,
      clientName: clientName || "",
      clientCUI: clientCUI ?? null,
      clientPhone: defaultPhone ?? null,
      origin,
    },
    {
      enabled: Boolean(open && clientName.trim().length > 0),
      refetchOnWindowFocus: false,
    }
  );

  const configQuery = waApi.getWhatsappConfig.useQuery(undefined, {
    enabled: Boolean(open),
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const cfg = configQuery.data;
    if (!cfg) return;
    setApiInstanceId(cfg.instanceId || "");
    setApiTokenInput(cfg.hasToken ? cfg.tokenMasked || "" : "");
    setApiAutoOverdue(Boolean(cfg.autoSendOnOverdue));
  }, [configQuery.data]);

  useEffect(() => {
    const prepared = payloadQuery.data;
    if (!prepared) return;

    if (!phoneTouched && prepared.clientPhone) {
      setPhoneInput(prepared.clientPhone);
    }

    if (!defaultTemplate && !messageTouched && prepared.templateKind) {
      setSelectedTemplate(prepared.templateKind);
    }

    if (!messageTouched) {
      const tplText =
        prepared.templates?.[selectedTemplate] || prepared.messageBody || "";
      if (tplText) {
        setMessageBody(tplText);
      }
    }

    if (prepared.ultramsgConfigured) {
      setDeliveryMode("ultramsg_api");
    } else {
      setDeliveryMode("wa_link");
    }
  }, [payloadQuery.data]);

  const handleSelectTemplate = (kind: WhatsappTemplateKind) => {
    setSelectedTemplate(kind);
    const prepared = payloadQuery.data;
    if (prepared?.templates?.[kind]) {
      setMessageBody(prepared.templates[kind]);
      setMessageTouched(false);
    }
  };

  const saveConfigMut = waApi.saveWhatsappConfig.useMutation({
    onSuccess: async (res: {
      instanceId: string;
      hasToken: boolean;
      tokenMasked: string;
    }) => {
      toast.success("Configurarea WhatsApp API (UltraMsg) a fost salvată.");
      const isReady = Boolean(res.instanceId && res.hasToken);
      setDeliveryMode(isReady ? "ultramsg_api" : "wa_link");
      setApiSettingsOpen(false);
      await Promise.all([
        configQuery.refetch(),
        payloadQuery.refetch(),
      ]);
    },
    onError: (err: any) => {
      toast.error(err?.message || "Eroare la salvarea configurării UltraMsg.");
    },
  });

  const dispatchMut = waApi.dispatch.useMutation({
    onError: (err: any) => {
      toast.error(
        err?.message || "Nu s-a putut trimite mesajul pe WhatsApp."
      );
    },
  });

  const normalizedPhonePreview = useMemo(
    () => normalizePhoneClientSide(phoneInput),
    [phoneInput]
  );

  const isUltramsgReady = Boolean(
    (configQuery.data?.instanceId && configQuery.data?.hasToken) ||
      payloadQuery.data?.ultramsgConfigured
  );

  const handleSaveApiConfig = () => {
    saveConfigMut.mutate({
      instanceId: apiInstanceId.trim(),
      token: apiTokenInput.trim(),
      clearToken: apiTokenInput.trim() === "",
      autoSendOnOverdue: apiAutoOverdue,
    });
  };

  const handleSubmitSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!/^\d{8,16}$/.test(normalizedPhonePreview)) {
      toast.error(
        "Introdu un număr valid de telefon WhatsApp (ex: 0722 123 456)."
      );
      return;
    }
    if (!messageBody.trim()) {
      toast.error("Mesajul WhatsApp nu poate fi gol.");
      return;
    }

    // Open blank window synchronously on user tap when using `wa_link` so iOS Safari never blocks it
    let waPopup: Window | null = null;
    if (deliveryMode === "wa_link" && typeof window !== "undefined") {
      waPopup = window.open("about:blank", "_blank");
    }

    try {
      const res = await dispatchMut.mutateAsync({
        docType,
        docId: docId && docId > 0 ? docId : payloadQuery.data?.docId ?? null,
        docNumber: docNumber || payloadQuery.data?.docNumber || null,
        templateKind: selectedTemplate,
        clientId: clientId ?? payloadQuery.data?.clientId ?? null,
        clientName,
        clientCUI: clientCUI ?? payloadQuery.data?.clientCUI ?? null,
        clientPhone: phoneInput.trim(),
        messageBody: messageBody.trim(),
        mode: deliveryMode,
      });

      // Refresh clients list quietly so saved phone appears immediately in client dossier
      utils.clients.list.invalidate().catch(() => {});

      if (res.mode === "ultramsg_api") {
        toast.success(
          `Mesajul WhatsApp a fost trimis direct către ${clientName}.`
        );
        onOpenChange(false);
        return;
      }

      const targetUrl =
        res.waUrl ||
        `https://wa.me/${normalizedPhonePreview}?text=${encodeURIComponent(
          messageBody.trim()
        )}`;

      if (waPopup && !waPopup.closed) {
        waPopup.opener = null;
        waPopup.location.href = targetUrl;
      } else if (typeof window !== "undefined") {
        window.open(targetUrl, "_blank", "noopener,noreferrer");
      }

      toast.success("Conversația WhatsApp a fost deschisă.");
      onOpenChange(false);
    } catch {
      if (waPopup && !waPopup.closed) {
        waPopup.close();
      }
    }
  };

  const displayDocLabel =
    docNumber || payloadQuery.data?.docNumber || null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[94vw] sm:max-w-[620px] max-h-[90vh] overflow-y-auto overscroll-contain p-0 gap-0 bg-[#f5f5f7] dark:bg-[#141416] border border-black/[0.08] dark:border-white/[0.1] rounded-2xl font-sans tabular-nums">
        {/* Header */}
        <div className="p-4 sm:p-5 pr-14 sm:pr-14 bg-white dark:bg-[#1c1c1e] border-b border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between gap-3">
          <DialogHeader className="text-left min-w-0">
            <DialogTitle className="text-[17px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] flex items-center gap-2">
              <MessageCircle className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <span className="truncate">Trimite pe WhatsApp</span>
            </DialogTitle>
            <DialogDescription className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d] truncate">
              {clientName}
              {displayDocLabel ? ` · Document ${displayDocLabel}` : ""}
            </DialogDescription>
          </DialogHeader>

          <button
            type="button"
            onClick={() => setApiSettingsOpen((prev) => !prev)}
            title="Configurare trimitere directă WhatsApp API (UltraMsg)"
            aria-label="Configurare trimitere directă WhatsApp API (UltraMsg)"
            className={`w-8 h-8 rounded-full shrink-0 inline-flex items-center justify-center cursor-pointer touch-manipulation ${
              apiSettingsOpen
                ? "bg-[#1d1d1f] text-white dark:bg-white dark:text-[#1d1d1f]"
                : "apple-btn-glass text-[#1d1d1f] dark:text-[#f5f5f7]"
            }`}
          >
            <Settings2 className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmitSend} className="p-4 sm:p-5 space-y-3.5">
          {/* Collapsible UltraMsg Direct API Configuration */}
          {apiSettingsOpen && (
            <div className="apple-surface p-3.5 space-y-3 border-emerald-500/25">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-[13px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                    Trimitere directă prin UltraMsg WhatsApp API
                  </div>
                  <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                    Opțional — trimite mesajele automat în fundal fără a mai
                    deschide aplicația WhatsApp.
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 min-w-0">
                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    UltraMsg Instance ID
                  </label>
                  <input
                    type="text"
                    value={apiInstanceId}
                    onChange={(e) => setApiInstanceId(e.target.value)}
                    placeholder="Ex: instance104520"
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>

                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Token API UltraMsg
                  </label>
                  <input
                    type="password"
                    value={apiTokenInput}
                    onChange={(e) => setApiTokenInput(e.target.value)}
                    placeholder="Token instanță UltraMsg"
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 pt-0.5">
                <label className="inline-flex items-center gap-2 text-[12px] text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer">
                  <Switch
                    checked={apiAutoOverdue}
                    onCheckedChange={setApiAutoOverdue}
                  />
                  <span>
                    Trimite automat memento la depășirea scadenței
                  </span>
                </label>

                <button
                  type="button"
                  disabled={saveConfigMut.isPending}
                  onClick={handleSaveApiConfig}
                  className="apple-btn-glass h-8 px-3.5 rounded-full text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center gap-1.5 cursor-pointer touch-manipulation"
                >
                  {saveConfigMut.isPending && (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  )}
                  <span>Salvează API</span>
                </button>
              </div>
            </div>
          )}

          {/* Segmented Template Picker */}
          <div className="space-y-1.5">
            <span className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
              Șablon mesaj
            </span>
            <div
              role="tablist"
              aria-label="Șablon mesaj WhatsApp"
              className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 p-1 rounded-2xl bg-[#e9e9ee] dark:bg-[#242426]"
            >
              {TEMPLATE_OPTIONS.map((opt) => {
                const isActive = selectedTemplate === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => handleSelectTemplate(opt.value)}
                    className={`h-8 px-2.5 rounded-full text-[12px] font-semibold transition-colors cursor-pointer touch-manipulation truncate ${
                      isActive
                        ? "bg-white dark:bg-[#3a3a3c] text-[#1d1d1f] dark:text-white shadow-xs"
                        : "text-[#636366] dark:text-[#98989d] hover:text-[#1d1d1f] dark:hover:text-white"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Client Phone Input */}
          <div className="apple-surface p-3.5 space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <label
                htmlFor="wa-client-phone-input"
                className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]"
              >
                Telefon WhatsApp client (se salvează automat în fișa clientului)
              </label>
              {normalizedPhonePreview.length >= 8 && (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 font-sans tabular-nums">
                  <CheckCircle2 className="w-3 h-3" />
                  <span>Format internațional: {normalizedPhonePreview}</span>
                </span>
              )}
            </div>

            <input
              id="wa-client-phone-input"
              type="tel"
              required
              value={phoneInput}
              onChange={(e) => {
                setPhoneInput(e.target.value);
                setPhoneTouched(true);
              }}
              placeholder="Ex: 0722 123 456 sau 0032 475 12 34 56"
              className="apple-input w-full min-w-0 h-10 px-3.5 text-[16px] md:text-[13.5px] font-sans tabular-nums touch-manipulation"
            />

            {isUltramsgReady && (
              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                  Mod expediere
                </span>
                <div className="inline-flex p-0.5 rounded-full bg-[#f2f2f7] dark:bg-[#2c2c2e]">
                  <button
                    type="button"
                    onClick={() => setDeliveryMode("ultramsg_api")}
                    className={`h-7 px-3 rounded-full text-[11.5px] font-semibold cursor-pointer touch-manipulation ${
                      deliveryMode === "ultramsg_api"
                        ? "bg-emerald-600 text-white"
                        : "text-[#636366] dark:text-[#98989d]"
                    }`}
                  >
                    Direct API (UltraMsg)
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeliveryMode("wa_link")}
                    className={`h-7 px-3 rounded-full text-[11.5px] font-semibold cursor-pointer touch-manipulation ${
                      deliveryMode === "wa_link"
                        ? "bg-emerald-600 text-white"
                        : "text-[#636366] dark:text-[#98989d]"
                    }`}
                  >
                    WhatsApp Web / App
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Message Body Textarea */}
          <div className="apple-surface p-3.5 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="wa-message-textarea"
                className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]"
              >
                Mesaj WhatsApp (include link-ul securizat către Portalul Client)
              </label>
              {payloadQuery.isFetching && (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#0071e3]" />
              )}
            </div>

            <textarea
              id="wa-message-textarea"
              rows={6}
              required
              value={messageBody}
              onChange={(e) => {
                setMessageBody(e.target.value);
                setMessageTouched(true);
              }}
              placeholder="Se pregătește mesajul personalizat cu detaliile facturii și link-ul portalului..."
              className="apple-input w-full min-w-0 px-3.5 py-2.5 text-[16px] md:text-[13px] leading-relaxed font-sans touch-manipulation resize-y"
            />
          </div>

          <DialogFooter className="gap-2 pt-1">
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className="apple-btn-glass h-9 px-4 rounded-full text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
            >
              Anulează
            </button>

            <button
              type="submit"
              disabled={dispatchMut.isPending || payloadQuery.isLoading}
              className="h-9 px-5 rounded-full text-[13px] font-semibold text-white bg-emerald-600 hover:bg-emerald-700 shadow-sm inline-flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation disabled:opacity-60"
            >
              {dispatchMut.isPending ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : deliveryMode === "ultramsg_api" ? (
                <Send className="w-3.5 h-3.5" />
              ) : (
                <ExternalLink className="w-3.5 h-3.5" />
              )}
              <span>
                {deliveryMode === "ultramsg_api"
                  ? "Trimite direct prin WhatsApp API"
                  : "Deschide în WhatsApp"}
              </span>
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export default WhatsappSendModal;
