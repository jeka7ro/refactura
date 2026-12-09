import { useState, useEffect, useMemo } from "react";
import {
  Landmark,
  RefreshCw,
  Loader2,
  X,
  Copy,
  Check,
  Download,
  KeyRound,
  Search,
  Settings2,
  Trash2,
  ArrowUpRight,
  ChevronDown,
} from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

interface OpenBankingModalProps {
  open: boolean;
  onClose: () => void;
  returnPath?: string;
  onSynced?: () => void;
}

const EU_COUNTRIES: Array<{ code: string; label: string }> = [
  { code: "RO", label: "România (RO)" },
  { code: "LT", label: "Lituania / Revolut EU (LT)" },
  { code: "BE", label: "Belgia / Wise EU (BE)" },
  { code: "DE", label: "Germania (DE)" },
  { code: "IT", label: "Italia (IT)" },
  { code: "FR", label: "Franța (FR)" },
  { code: "NL", label: "Olanda (NL)" },
  { code: "AT", label: "Austria (AT)" },
  { code: "IE", label: "Irlanda (IE)" },
];

function BankBrandLogo({
  name,
  country,
  logoUrl,
}: {
  name: string;
  country?: string | null;
  logoUrl?: string | null;
}) {
  const [failed, setFailed] = useState(false);
  const isSaltBank = /\bsalt\b/i.test(name || "");
  const resolvedSrc = useMemo(() => {
    if (logoUrl && logoUrl.trim()) return logoUrl.trim();
    if (!name || isSaltBank) return "";
    const cc = String(country || "RO").trim().toUpperCase() || "RO";
    return `https://enablebanking.com/brands/${encodeURIComponent(cc)}/${encodeURIComponent(
      name.trim()
    )}/`;
  }, [name, country, logoUrl, isSaltBank]);

  useEffect(() => {
    setFailed(false);
  }, [resolvedSrc]);

  if (isSaltBank && (!logoUrl || failed)) {
    return (
      <span className="h-9 w-[86px] sm:w-[96px] rounded-[10px] bg-[#00483A] border border-black/[0.08] dark:border-white/[0.14] px-2.5 py-1 flex items-center justify-center gap-1 shrink-0 shadow-[0_1px_2px_rgba(0,0,0,0.06)] overflow-hidden select-none">
        <span className="w-2 h-2 rounded-full bg-[#56F09F] shrink-0" aria-hidden="true" />
        <span className="text-[13px] font-extrabold tracking-[-0.03em] text-white leading-none">
          salt
        </span>
      </span>
    );
  }

  if (!resolvedSrc || failed) {
    return (
      <span className="w-9 h-9 rounded-[10px] bg-white dark:bg-[#1c1c1e] border border-black/[0.06] dark:border-white/[0.10] flex items-center justify-center shrink-0">
        <Landmark
          className="w-4 h-4 text-[#1d1d1f] dark:text-[#f5f5f7]"
          aria-hidden="true"
        />
      </span>
    );
  }

  return (
    <span className="h-9 w-[86px] sm:w-[96px] rounded-[10px] bg-white border border-black/[0.07] dark:border-white/[0.14] px-2 py-1 flex items-center justify-center shrink-0 shadow-[0_1px_2px_rgba(0,0,0,0.03)] overflow-hidden">
      <img
        src={resolvedSrc}
        alt={name}
        loading="lazy"
        decoding="async"
        onError={() => setFailed(true)}
        className="max-h-[22px] max-w-full w-auto h-auto object-contain select-none"
      />
    </span>
  );
}

function formatMoney(val: number | null | undefined, currency = "RON"): string {
  if (val === null || val === undefined || isNaN(Number(val))) return "—";
  return `${Number(val).toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

function formatDateRo(raw?: string | Date | null): string {
  if (!raw) return "—";
  const d = raw instanceof Date ? raw : new Date(String(raw));
  if (isNaN(d.getTime())) return String(raw);
  return d.toLocaleDateString("ro-RO");
}

function formatDateTimeRo(raw?: string | Date | null): string {
  if (!raw) return "—";
  const str = raw instanceof Date ? raw.toISOString() : String(raw).trim();
  const isoCandidate =
    raw instanceof Date || str.includes("T")
      ? str
      : `${str.replace(" ", "T")}Z`;
  const d = new Date(isoCandidate);
  if (isNaN(d.getTime())) return String(raw);
  return new Intl.DateTimeFormat("ro-RO", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

function downloadPemFile(content: string, fileName: string) {
  const blob = new Blob([content], { type: "application/x-pem-file;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export default function OpenBankingModal({
  open,
  onClose,
  returnPath = "/extrase-cont",
  onSynced,
}: OpenBankingModalProps) {
  const utils = trpc.useUtils();
  const [showConfigPanel, setShowConfigPanel] = useState(false);
  const [showCustomPrivateKey, setShowCustomPrivateKey] = useState(false);
  const [appIdInput, setAppIdInput] = useState("");
  const [customPrivateKey, setCustomPrivateKey] = useState("");
  const [autoSyncEnabled, setAutoSyncEnabled] = useState(true);
  const [copiedCallback, setCopiedCallback] = useState(false);
  const [copiedCert, setCopiedCert] = useState(false);

  const [country, setCountry] = useState("RO");
  const [psuType, setPsuType] = useState<"business" | "personal">("business");
  const [bankSearch, setBankSearch] = useState("");
  const [authorizingBank, setAuthorizingBank] = useState<string | null>(null);
  const [disconnectTarget, setDisconnectTarget] = useState<{
    id: number;
    name: string;
    removeTx: boolean;
  } | null>(null);

  const statusQuery = trpc.openBanking.getStatus.useQuery(undefined, {
    enabled: open,
  });

  const isConfigured = Boolean(statusQuery.data?.isConfigured);
  const connections = statusQuery.data?.connections || [];

  useEffect(() => {
    if (statusQuery.data) {
      if (statusQuery.data.applicationId && !appIdInput) {
        setAppIdInput(statusQuery.data.applicationId);
      }
      setAutoSyncEnabled(statusQuery.data.autoSyncEnabled);
      if (!statusQuery.data.isConfigured) {
        setShowConfigPanel(true);
      }
    }
  }, [statusQuery.data?.isConfigured, statusQuery.data?.applicationId]);

  const banksQuery = trpc.openBanking.listBanks.useQuery(
    { country },
    { enabled: open && isConfigured }
  );

  const invalidateAllFinancials = async () => {
    await Promise.all([
      statusQuery.refetch(),
      utils.openBanking.getStatus.invalidate(),
      utils.openBanking.listNotifications.invalidate(),
      utils.bankStatements.accountBalances.invalidate(),
      utils.bankStatements.accountBalances.refetch(),
      utils.bankStatements.list.invalidate(),
      utils.bankStatements.listTransactions.invalidate(),
      utils.emittedInvoice.list.invalidate(),
      utils.invoiceArchive.list.invalidate(),
      utils.invoiceArchive.stats.invalidate(),
      utils.reinvoice.list.invalidate(),
      utils.accountantPortal.getData.invalidate(),
    ]);
    onSynced?.();
  };

  const generateCertMutation = trpc.openBanking.generateCertificate.useMutation({
    onSuccess: (res) => {
      downloadPemFile(res.publicCertPem, res.fileName);
      toast.success(
        "Certificatul RSA (.pem) a fost generat și descărcat. Încarcă-l în Enable Banking și lipește Application ID."
      );
      statusQuery.refetch();
    },
    onError: (err) => toast.error(err.message),
  });

  const saveConfigMutation = trpc.openBanking.saveConfig.useMutation({
    onSuccess: () => {
      toast.success("Configurația Enable Banking PSD2 a fost salvată.");
      setCustomPrivateKey("");
      setShowCustomPrivateKey(false);
      setShowConfigPanel(false);
      statusQuery.refetch();
      banksQuery.refetch();
    },
    onError: (err) => toast.error(err.message),
  });

  const startAuthMutation = trpc.openBanking.startAuth.useMutation({
    onSuccess: (res) => {
      window.location.href = res.url;
    },
    onError: (err) => {
      setAuthorizingBank(null);
      toast.error(err.message);
    },
  });

  const syncNowMutation = trpc.openBanking.syncNow.useMutation({
    onSuccess: (res) => {
      const recNote =
        res.autoReconciledInvoices > 0
          ? ` · ${res.autoReconciledInvoices} ${
              res.autoReconciledInvoices === 1
                ? "factură bifată automat"
                : "facturi bifate automat"
            }`
          : "";
      const dupNote =
        res.skippedManualDuplicates > 0
          ? ` (${res.skippedManualDuplicates} existente deja în PDF-uri ignorate)`
          : "";
      toast.success(
        `Sincronizare PSD2 completă: ${res.importedTransactions} tranzacții preluate${dupNote}${recNote}.`
      );
      invalidateAllFinancials();
    },
    onError: (err) => toast.error(err.message),
  });

  const disconnectMutation = trpc.openBanking.disconnect.useMutation({
    onSuccess: () => {
      toast.success("Conexiunea bancară PSD2 a fost deconectată.");
      setDisconnectTarget(null);
      invalidateAllFinancials();
    },
    onError: (err) => toast.error(err.message),
  });

  const callbackUrl = useMemo(() => {
    if (statusQuery.data?.callbackUrl && statusQuery.data.callbackUrl.startsWith("https://")) {
      return statusQuery.data.callbackUrl;
    }
    if (typeof window !== "undefined" && window.location?.origin) {
      return `${window.location.origin}/api/open-banking/callback`;
    }
    return statusQuery.data?.callbackUrl || "/api/open-banking/callback";
  }, [statusQuery.data?.callbackUrl]);

  const filteredBanks = useMemo(() => {
    const raw = banksQuery.data?.banks || [];
    const q = bankSearch.trim().toLowerCase();
    return raw.filter((b: any) => {
      if (b.psuTypes && Array.isArray(b.psuTypes) && !b.psuTypes.includes(psuType)) {
        return false;
      }
      if (!q) return true;
      return (
        b.name.toLowerCase().includes(q) ||
        (b.bic && String(b.bic).toLowerCase().includes(q))
      );
    });
  }, [banksQuery.data?.banks, bankSearch, psuType]);

  if (!open) return null;

  const handleCopyCallback = () => {
    navigator.clipboard.writeText(callbackUrl);
    setCopiedCallback(true);
    toast.success("Redirect URL copiat în clipboard.");
    setTimeout(() => setCopiedCallback(false), 1800);
  };

  const handleSaveConfig = (e: React.FormEvent) => {
    e.preventDefault();
    if (!appIdInput.trim()) {
      toast.error("Completează Application ID din Enable Banking.");
      return;
    }
    saveConfigMutation.mutate({
      applicationId: appIdInput.trim(),
      privateKeyPem: customPrivateKey.trim() || undefined,
      autoSyncEnabled,
    });
  };

  const handleConnectBank = (bankName: string, bankCountry: string) => {
    setAuthorizingBank(bankName);
    startAuthMutation.mutate({
      aspspName: bankName,
      aspspCountry: bankCountry,
      psuType,
      origin: typeof window !== "undefined" ? window.location.origin : undefined,
      returnPath,
      consentDays: 90,
    });
  };

  return (
    <>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 dark:bg-black/70 backdrop-blur-sm p-3 sm:p-5 overscroll-contain"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div className="bg-white dark:bg-[#1c1c1e] border border-black/[0.08] dark:border-white/[0.10] rounded-[22px] shadow-2xl w-full max-w-3xl max-h-[92vh] flex flex-col overflow-hidden overscroll-contain">
          {/* Header */}
          <div className="px-4 sm:px-5 py-3.5 border-b border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between gap-3 shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="w-8 h-8 rounded-full bg-[#f2f2f7] dark:bg-[#2c2c2e] flex items-center justify-center shrink-0">
                <Landmark className="w-4 h-4 text-[#1d1d1f] dark:text-[#f5f5f7]" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <h2 className="text-[16px] sm:text-[17px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                  Open Banking PSD2 — Sincronizare Bănci
                </h2>
                <p className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] truncate">
                  UniCredit Bank, BT, ING, BCR, Raiffeisen, BRD, CEC, Revolut (prin Enable Banking AIS)
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {isConfigured && (
                <button
                  type="button"
                  onClick={() => setShowConfigPanel((v) => !v)}
                  title="Configurare API"
                  aria-label="Configurare API"
                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
                >
                  <Settings2 className="w-4 h-4" aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                title="Închide"
                aria-label="Închide"
                className="apple-btn-glass w-8 h-8 rounded-full flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Body */}
          <div className="p-4 sm:p-5 overflow-y-auto flex-1 space-y-4 overscroll-contain">
            {statusQuery.isLoading ? (
              <div className="py-16 flex items-center justify-center">
                <Loader2 className="w-6 h-6 animate-spin text-[#6e6e73]" />
              </div>
            ) : (
              <>
                {/* 1. Enable Banking API Configuration Panel */}
                {(!isConfigured || showConfigPanel) && (
                  <form
                    onSubmit={handleSaveConfig}
                    className="rounded-[16px] border border-black/[0.08] dark:border-white/[0.10] bg-[#fafafa] dark:bg-[#242426] p-4 space-y-3.5"
                  >
                    <div className="flex items-start justify-between gap-3 flex-wrap">
                      <div className="min-w-0">
                        <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                          Configurare Conector Enable Banking (PSD2)
                        </div>
                        <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-0.5 leading-relaxed">
                          Pentru conturile propriei tale firme (ex. UniCredit BusinessNet), modul{" "}
                          <strong className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                            Restricted / Own Accounts
                          </strong>{" "}
                          din{" "}
                          <a
                            href="https://enablebanking.com/cp/applications"
                            target="_blank"
                            rel="noopener noreferrer"
                            className="underline font-medium text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center gap-0.5"
                          >
                            enablebanking.com
                            <ArrowUpRight className="w-3 h-3" aria-hidden="true" />
                          </a>{" "}
                          este gratuit.
                        </p>
                      </div>
                    </div>

                    {/* Step 1: Generate / Download RSA Certificate */}
                    <div className="rounded-[12px] bg-white dark:bg-[#1c1c1e] border border-black/[0.06] dark:border-white/[0.08] p-3 flex items-center justify-between gap-3 flex-wrap">
                      <div className="min-w-0 flex-1">
                        <div className="text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                          Pasul 1 · Certificat public X.509 (.pem)
                        </div>
                        <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                          {statusQuery.data?.hasPrivateKey
                            ? "Cheia RSA este salvată securizat pe server. Încarcă certificatul .pem în Enable Banking."
                            : "Generează automat perechea RSA-2048 și descarcă certificatul .pem pentru Enable Banking."}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {statusQuery.data?.publicCertPem && (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                navigator.clipboard.writeText(
                                  statusQuery.data!.publicCertPem!
                                );
                                setCopiedCert(true);
                                toast.success("Textul certificatului PEM a fost copiat!");
                                setTimeout(() => setCopiedCert(false), 1800);
                              }}
                              title="Copiază textul certificatului PEM"
                              aria-label="Copiază textul certificatului PEM"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                            >
                              {copiedCert ? (
                                <Check className="w-3.5 h-3.5" aria-hidden="true" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                              )}
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                downloadPemFile(
                                  statusQuery.data!.publicCertPem!,
                                  "enable-banking-cert.pem"
                                )
                              }
                              title="Descarcă fișierul .pem"
                              aria-label="Descarcă fișierul .pem"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                            >
                              <Download className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          onClick={() => generateCertMutation.mutate()}
                          disabled={generateCertMutation.isPending}
                          title={
                            statusQuery.data?.hasPrivateKey
                              ? "Regenerează certificatul (.pem)"
                              : "Generează certificatul (.pem)"
                          }
                          aria-label={
                            statusQuery.data?.hasPrivateKey
                              ? "Regenerează certificatul (.pem)"
                              : "Generează certificatul (.pem)"
                          }
                          className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer disabled:opacity-50"
                        >
                          {generateCertMutation.isPending ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <KeyRound className="w-3.5 h-3.5" aria-hidden="true" />
                          )}
                        </button>
                      </div>
                    </div>

                    {/* Step 2: Copy Redirect URL */}
                    <div className="rounded-[12px] bg-white dark:bg-[#1c1c1e] border border-black/[0.06] dark:border-white/[0.08] p-3 space-y-1.5">
                      <div className="text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                        Pasul 2 · Redirect URL (lipește-l în aplicația din Enable Banking)
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="flex-1 min-w-0 px-3 py-1.5 rounded-[10px] bg-[#f5f5f7] dark:bg-[#2c2c2e] text-[12px] text-[#1d1d1f] dark:text-[#f5f5f7] font-sans tabular-nums truncate">
                          {callbackUrl}
                        </span>
                        <button
                          type="button"
                          onClick={handleCopyCallback}
                          title="Copiază Redirect URL"
                          aria-label="Copiază Redirect URL"
                          className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] shrink-0 cursor-pointer"
                        >
                          {copiedCallback ? (
                            <Check className="w-3.5 h-3.5" aria-hidden="true" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                          )}
                        </button>
                      </div>
                    </div>

                    {/* Step 3: Paste Application ID */}
                    <div className="rounded-[12px] bg-white dark:bg-[#1c1c1e] border border-black/[0.06] dark:border-white/[0.08] p-3 space-y-2.5">
                      <div>
                        <label
                          htmlFor="ob-app-id"
                          className="block text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] mb-1"
                        >
                          Pasul 3 · Application ID (primit după încărcarea certificatului)
                        </label>
                        <input
                          id="ob-app-id"
                          name="applicationId"
                          type="text"
                          autoComplete="off"
                          spellCheck={false}
                          value={appIdInput}
                          onChange={(e) => setAppIdInput(e.target.value)}
                          placeholder="ex: a1b2c3d4-e5f6-7890-abcd-ef1234567890…"
                          className="w-full h-9 px-3 rounded-[10px] border border-black/[0.10] dark:border-white/[0.14] bg-[#fafafa] dark:bg-[#2c2c2e] text-[16px] sm:text-[13px] text-[#1d1d1f] dark:text-[#f5f5f7] font-sans tabular-nums focus:outline-none focus:ring-2 focus:ring-black/20 dark:focus:ring-white/25"
                        />
                      </div>

                      <div>
                        <button
                          type="button"
                          onClick={() => setShowCustomPrivateKey((v) => !v)}
                          className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[#6e6e73] hover:text-[#1d1d1f] dark:text-[#98989d] dark:hover:text-white cursor-pointer"
                        >
                          <ChevronDown
                            className={`w-3.5 h-3.5 transition-transform ${
                              showCustomPrivateKey ? "rotate-180" : ""
                            }`}
                            aria-hidden="true"
                          />
                          <span>Am deja o cheie privată RSA proprie (.key / .pem)</span>
                        </button>
                        {showCustomPrivateKey && (
                          <textarea
                            name="privateKeyPem"
                            rows={4}
                            spellCheck={false}
                            value={customPrivateKey}
                            onChange={(e) => setCustomPrivateKey(e.target.value)}
                            placeholder="-----BEGIN PRIVATE KEY-----…"
                            className="mt-2 w-full p-2.5 rounded-[10px] border border-black/[0.10] dark:border-white/[0.14] bg-[#fafafa] dark:bg-[#2c2c2e] text-[16px] sm:text-[12px] text-[#1d1d1f] dark:text-[#f5f5f7] font-sans tabular-nums focus:outline-none focus:ring-2 focus:ring-black/20 dark:focus:ring-white/25"
                          />
                        )}
                      </div>

                      <div className="flex items-center justify-between gap-3 pt-1 flex-wrap">
                        <label className="inline-flex items-center gap-2 text-[12px] text-[#3a3a3c] dark:text-[#d1d1d6] cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={autoSyncEnabled}
                            onChange={(e) => setAutoSyncEnabled(e.target.checked)}
                            className="w-4 h-4 rounded border-black/20 dark:border-white/25 cursor-pointer"
                          />
                          <span>Sincronizare automată orară în aplicație (08:00–20:00) + 4 verificări de fundal PSD2 (08, 12, 16, 20)</span>
                        </label>

                        <button
                          type="submit"
                          disabled={saveConfigMutation.isPending}
                          className="apple-btn-prominent h-8 px-4 rounded-full text-white text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                        >
                          {saveConfigMutation.isPending && (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          )}
                          <span>Salvează Configurația</span>
                        </button>
                      </div>
                    </div>
                  </form>
                )}

                {/* 2. Connected Bank Accounts */}
                {connections.length > 0 && (
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <h3 className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                        Bănci Conectate ({connections.length})
                      </h3>
                      <button
                        type="button"
                        onClick={() => syncNowMutation.mutate({ daysBack: 90 })}
                        disabled={syncNowMutation.isPending}
                        title="Sincronizează toate conturile"
                        aria-label="Sincronizează toate conturile"
                        className="apple-btn-prominent w-8 h-8 rounded-full text-white inline-flex items-center justify-center cursor-pointer disabled:opacity-50"
                      >
                        <RefreshCw
                          className={`w-3.5 h-3.5 ${
                            syncNowMutation.isPending ? "animate-spin" : ""
                          }`}
                          aria-hidden="true"
                        />
                      </button>
                    </div>

                    <div className="space-y-2.5">
                      {connections.map((conn: any) => {
                        const matchedBankMeta = (banksQuery.data?.banks || []).find(
                          (b: any) =>
                            String(b.name || "").trim().toLowerCase() ===
                            String(conn.aspspName || "").trim().toLowerCase()
                        );
                        return (
                        <div
                          key={conn.id}
                          className="rounded-[16px] border border-black/[0.07] dark:border-white/[0.09] bg-[#fafafa] dark:bg-[#242426] p-3.5 space-y-2.5"
                        >
                          <div className="flex items-start justify-between gap-3 flex-wrap">
                            <div className="flex items-center gap-3 min-w-0">
                              <BankBrandLogo
                                name={conn.aspspName}
                                country={conn.aspspCountry}
                                logoUrl={matchedBankMeta?.logo}
                              />
                              <div className="min-w-0">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="text-[14px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                  {conn.aspspName}
                                </span>
                                <span className="px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-black/[0.05] dark:bg-white/[0.09] text-[#3a3a3c] dark:text-[#d1d1d6]">
                                  {conn.psuType === "personal" ? "Personal" : "Business"}
                                </span>
                                <span className="px-2 py-0.5 rounded-full text-[10.5px] font-medium border border-black/[0.09] dark:border-white/[0.12] text-[#1d1d1f] dark:text-[#f5f5f7]">
                                  {conn.status === "active"
                                    ? "Conectat"
                                    : conn.status === "expired"
                                      ? "Consimțământ expirat"
                                      : "Eroare conexiune"}
                                </span>
                              </div>
                              <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] mt-0.5 tabular-nums">
                                {conn.validUntil
                                  ? `Acces PSD2 valabil până la ${formatDateRo(conn.validUntil)}`
                                  : "Acces PSD2 activ"}
                                {conn.lastSyncedAt
                                  ? ` · Ultima sincronizare: ${formatDateTimeRo(conn.lastSyncedAt)}`
                                  : ""}
                                {autoSyncEnabled && conn.status === "active"
                                  ? " · Auto-sync PSD2 (08:00 · 12:00 · 16:00 · 20:00 + orar în sesiune)"
                                  : ""}
                              </div>
                              {conn.lastError && (
                                <div className="text-[11.5px] text-[#3a3a3c] dark:text-[#d1d1d6] mt-1">
                                  Detaliu: {conn.lastError}
                                </div>
                              )}
                              </div>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              {conn.status === "active" ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    syncNowMutation.mutate({
                                      connectionId: conn.id,
                                      daysBack: 90,
                                    })
                                  }
                                  disabled={syncNowMutation.isPending}
                                  title="Sincronizează conturile acestei bănci"
                                  aria-label="Sincronizează conturile acestei bănci"
                                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer disabled:opacity-50"
                                >
                                  <RefreshCw
                                    className={`w-3.5 h-3.5 ${
                                      syncNowMutation.isPending ? "animate-spin" : ""
                                    }`}
                                    aria-hidden="true"
                                  />
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleConnectBank(conn.aspspName, conn.aspspCountry)
                                  }
                                  title="Reautorizează conexiunea PSD2"
                                  aria-label={`Reautorizează ${conn.aspspName}`}
                                  className="apple-btn-prominent w-8 h-8 rounded-full inline-flex items-center justify-center text-white cursor-pointer"
                                >
                                  <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() =>
                                  setDisconnectTarget({
                                    id: conn.id,
                                    name: conn.aspspName,
                                    removeTx: false,
                                  })
                                }
                                title="Deconectează banca"
                                aria-label={`Deconectează ${conn.aspspName}`}
                                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#6e6e73] hover:text-[#1d1d1f] dark:text-[#98989d] dark:hover:text-white cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>

                          {conn.accounts?.length > 0 && (
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 tabular-nums">
                              {conn.accounts.map((acc: any) => (
                                <div
                                  key={acc.id}
                                  className="rounded-[12px] bg-white dark:bg-[#1c1c1e] border border-black/[0.06] dark:border-white/[0.08] px-3 py-2 flex items-center justify-between gap-2 min-w-0"
                                >
                                  <div className="min-w-0">
                                    <div className="text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                                      {acc.iban || acc.accountName || "Cont curent"}
                                    </div>
                                    <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                                      {acc.currency}
                                      {acc.syncedTxCount > 0
                                        ? ` · ${acc.syncedTxCount} tranzacții PSD2`
                                        : ""}
                                    </div>
                                  </div>
                                  <div className="text-right shrink-0">
                                    <div className="text-[13px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                      {acc.latestBalance !== null
                                        ? formatMoney(acc.latestBalance, acc.currency)
                                        : "—"}
                                    </div>
                                    <div className="text-[10.5px] text-[#8e8e93]">Sold</div>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                      })}
                    </div>
                  </div>
                )}

                {/* 3. Connect New Bank (ASPSP Picker) */}
                {isConfigured && (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <h3 className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                        Conectează o Bancă Nouă
                      </h3>

                      <div className="apple-segmented shrink-0">
                        <button
                          type="button"
                          data-active={psuType === "business"}
                          onClick={() => setPsuType("business")}
                          className="apple-segmented-item px-3 text-[12px] cursor-pointer"
                        >
                          Cont Firmă (Business)
                        </button>
                        <button
                          type="button"
                          data-active={psuType === "personal"}
                          onClick={() => setPsuType("personal")}
                          className="apple-segmented-item px-3 text-[12px] cursor-pointer"
                        >
                          Cont Personal
                        </button>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 flex-wrap">
                      <div className="w-full sm:w-[210px] shrink-0">
                        <Select value={country} onValueChange={setCountry}>
                          <SelectTrigger
                            aria-label="Țara băncii"
                            className="h-9 rounded-full bg-[#fafafa] dark:bg-[#242426] border-black/[0.08] dark:border-white/[0.10] text-[13px]"
                          >
                            <SelectValue placeholder="Țara" />
                          </SelectTrigger>
                          <SelectContent>
                            {EU_COUNTRIES.map((c) => (
                              <SelectItem key={c.code} value={c.code}>
                                {c.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="relative flex-1 min-w-[180px]">
                        <Search
                          className="w-3.5 h-3.5 text-[#8e8e93] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                          aria-hidden="true"
                        />
                        <input
                          type="text"
                          name="bankSearch"
                          autoComplete="off"
                          value={bankSearch}
                          onChange={(e) => setBankSearch(e.target.value)}
                          placeholder="Caută banca (ex. UniCredit, ING, BT, BCR, Revolut)…"
                          className="w-full h-9 pl-8 pr-3 rounded-full border border-black/[0.08] dark:border-white/[0.10] bg-[#fafafa] dark:bg-[#242426] text-[16px] sm:text-[13px] text-[#1d1d1f] dark:text-[#f5f5f7] focus:outline-none focus:ring-2 focus:ring-black/20 dark:focus:ring-white/25"
                        />
                      </div>
                    </div>

                    {banksQuery.isLoading ? (
                      <div className="py-10 flex items-center justify-center">
                        <Loader2 className="w-5 h-5 animate-spin text-[#6e6e73]" />
                      </div>
                    ) : banksQuery.data?.error ? (
                      <div className="rounded-[14px] border border-black/[0.08] dark:border-white/[0.10] bg-[#fafafa] dark:bg-[#242426] p-4 text-[12.5px] text-[#3a3a3c] dark:text-[#d1d1d6] space-y-2">
                        <div className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                          Nu s-a putut încărca lista de bănci din Enable Banking
                        </div>
                        <div>{banksQuery.data.error}</div>
                        <button
                          type="button"
                          onClick={() => setShowConfigPanel(true)}
                          className="apple-btn-glass h-8 px-3 rounded-full text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                        >
                          Verifică Application ID & Certificatul
                        </button>
                      </div>
                    ) : filteredBanks.length === 0 ? (
                      /\bsalt\b|\broin/i.test(bankSearch.trim()) ? (
                        <div className="rounded-[14px] border border-black/[0.08] dark:border-white/[0.10] bg-[#fafafa] dark:bg-[#242426] p-3.5 flex items-start gap-3 text-left">
                          <BankBrandLogo name="Salt Bank" country="RO" />
                          <div className="min-w-0 space-y-1">
                            <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                              Salt Bank (RO · ROINROBU) — prin Extrase PDF / CSV
                            </div>
                            <p className="text-[12px] text-[#636366] dark:text-[#98989d] leading-relaxed">
                              Enable Banking nu oferă încă un conector direct PSD2 pentru Salt Bank. Poți încărca extrasele{" "}
                              <strong className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">PDF, CSV sau Excel</strong>{" "}
                              din aplicația Salt Bank / Salt Business folosind butonul{" "}
                              <strong className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">+</strong> din Extrase de Cont — aplicația detectează automat contul{" "}
                              <span className="tabular-nums font-medium">ROxx ROIN…</span>, afișează soldul pe cardurile bancare și bifează automat facturile.
                            </p>
                          </div>
                        </div>
                      ) : (
                        <div className="py-8 text-center text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
                          Nicio bancă găsită pentru filtrul selectat.
                        </div>
                      )
                    ) : (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-[290px] overflow-y-auto pr-0.5">
                        {filteredBanks.map((bank: any) => {
                          const isBusy = authorizingBank === bank.name;
                          return (
                            <button
                              key={`${bank.country}-${bank.name}`}
                              type="button"
                              disabled={Boolean(authorizingBank)}
                              title={`Conectează ${bank.name}`}
                              aria-label={`Conectează ${bank.name}`}
                              onClick={() => handleConnectBank(bank.name, bank.country)}
                              className="group rounded-[14px] border border-black/[0.07] dark:border-white/[0.09] bg-[#fafafa] hover:bg-[#f0f0f3] dark:bg-[#242426] dark:hover:bg-[#2c2c2e] px-3 py-2.5 flex items-center justify-between gap-2.5 text-left transition-colors cursor-pointer disabled:opacity-50 min-w-0"
                            >
                              <div className="flex items-center gap-2.5 min-w-0">
                                <BankBrandLogo
                                  name={bank.name}
                                  country={bank.country}
                                  logoUrl={bank.logo}
                                />
                                <div className="min-w-0">
                                  <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                                    {bank.name}
                                  </div>
                                  <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] tabular-nums truncate">
                                    {bank.country}
                                    {bank.bic ? ` · ${bank.bic}` : ""}
                                  </div>
                                </div>
                              </div>

                              <span className="w-7 h-7 rounded-full bg-white dark:bg-[#1c1c1e] border border-black/[0.08] dark:border-white/[0.10] text-[#1d1d1f] dark:text-[#f5f5f7] shrink-0 inline-flex items-center justify-center group-hover:bg-black/[0.04] dark:group-hover:bg-white/[0.08] transition-colors">
                                {isBusy ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                                ) : (
                                  <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
                                )}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {/* Disconnect Confirmation AlertDialog (zero native browser popups) */}
      <AlertDialog
        open={Boolean(disconnectTarget)}
        onOpenChange={(v) => {
          if (!v) setDisconnectTarget(null);
        }}
      >
        <AlertDialogContent className="rounded-[20px]">
          <AlertDialogHeader>
            <AlertDialogTitle>
              Deconectezi {disconnectTarget?.name}?
            </AlertDialogTitle>
            <AlertDialogDescription className="space-y-3">
              <span className="block">
                Sesiunea PSD2 cu această bancă va fi revocată și sincronizarea automată se va opri.
              </span>
              <label className="inline-flex items-center gap-2 text-[12.5px] text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer select-none pt-1">
                <input
                  type="checkbox"
                  checked={Boolean(disconnectTarget?.removeTx)}
                  onChange={(e) =>
                    setDisconnectTarget((prev) =>
                      prev ? { ...prev, removeTx: e.target.checked } : null
                    )
                  }
                  className="w-4 h-4 rounded border-black/20 dark:border-white/25 cursor-pointer"
                />
                <span>Șterge și tranzacțiile preluate prin PSD2 din Evidență Bancă</span>
              </label>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-full">Anulează</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (!disconnectTarget) return;
                disconnectMutation.mutate({
                  connectionId: disconnectTarget.id,
                  removeSyncedTransactions: disconnectTarget.removeTx,
                });
              }}
              className="rounded-full bg-[#1d1d1f] text-white hover:bg-black dark:bg-white dark:text-black"
            >
              Deconectează
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
