import { useState } from "react";
import {
  ShoppingBag,
  Plus,
  Copy,
  Check,
  Trash2,
  Power,
  Loader2,
} from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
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
import { Switch } from "@/components/ui/switch";

export function EcommerceConnectorsCard() {
  const ft = (trpc as any).fiscalAndTransport;
  const connectorsQuery = ft.listEcommerceConnectors.useQuery();
  const connectors: any[] = connectorsQuery.data || [];

  const [createOpen, setCreateOpen] = useState(false);
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [platform, setPlatform] = useState<"woocommerce" | "shopify">("woocommerce");
  const [storeName, setStoreName] = useState("");
  const [storeUrl, setStoreUrl] = useState("");
  const [invoiceSeries, setInvoiceSeries] = useState("FACT");
  const [defaultVatRate, setDefaultVatRate] = useState("21");
  const [autoSendEmail, setAutoSendEmail] = useState(true);
  const [deductStock, setDeductStock] = useState(true);

  const createMutation = ft.createEcommerceConnector.useMutation({
    onSuccess: () => {
      toast.success("Conector e-Commerce creat. Copiază URL-ul și Secretul HMAC în magazin.");
      setCreateOpen(false);
      setStoreName("");
      setStoreUrl("");
      connectorsQuery.refetch();
    },
    onError: (e: any) => toast.error(e?.message || "Eroare la creare conector."),
  });

  const toggleMutation = ft.toggleEcommerceConnector.useMutation({
    onSuccess: () => {
      connectorsQuery.refetch();
    },
    onError: (e: any) => toast.error(e?.message || "Eroare la actualizare."),
  });

  const deleteMutation = ft.deleteEcommerceConnector.useMutation({
    onSuccess: () => {
      toast.success("Conector șters.");
      setDeleteId(null);
      connectorsQuery.refetch();
    },
    onError: (e: any) => toast.error(e?.message || "Eroare la ștergere."),
  });

  const copyValue = (key: string, val: string, label: string) => {
    navigator.clipboard.writeText(val);
    setCopiedId(key);
    toast.success(`${label} copiat în clipboard`);
    setTimeout(() => setCopiedId(null), 1800);
  };

  const origin =
    typeof window !== "undefined" ? window.location.origin : "https://facturaspv.ro";

  return (
    <div className="apple-surface overflow-hidden font-sans tabular-nums">
      <div className="px-4 sm:px-5 py-3.5 border-b border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="w-8 h-8 rounded-[10px] bg-[#f2f4f7] dark:bg-[#2c2c2e] flex items-center justify-center shrink-0">
            <ShoppingBag className="w-4 h-4 text-[#1d1d1f] dark:text-[#f5f5f7]" />
          </span>
          <div className="min-w-0">
            <h2 className="text-[14.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
              Magazine Online (WooCommerce & Shopify)
            </h2>
            <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d] truncate">
              Emitere automată de factură + descărcare stoc la fiecare comandă achitată (HMAC-SHA256)
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => setCreateOpen(true)}
          title="Conectează magazin WooCommerce sau Shopify"
          aria-label="Conectează magazin WooCommerce sau Shopify"
          className="apple-btn-prominent w-8 h-8 rounded-full text-white inline-flex items-center justify-center cursor-pointer shrink-0 touch-manipulation"
        >
          <Plus className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      {connectors.length === 0 ? (
        <div className="px-5 py-7 text-center text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
          Niciun magazin online conectat încă pentru această firmă. Conectează WooCommerce sau Shopify pentru facturare automată la comandă.
        </div>
      ) : (
        <div className="divide-y divide-black/[0.05] dark:divide-white/[0.07]">
          {connectors.map((c: any) => {
            const webhookUrl = `${origin}/api/webhooks/${c.platform}/${c.webhookToken}`;
            const isActive = Number(c.isActive) === 1;
            return (
              <div
                key={c.id}
                className="px-4 sm:px-5 py-3.5 flex flex-col md:flex-row md:items-center justify-between gap-3 min-w-0"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                      {c.storeName}
                    </span>
                    <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#3a3a3c] dark:text-[#ebebf5]">
                      {c.platform === "shopify" ? "Shopify" : "WooCommerce"}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                        isActive
                          ? "bg-emerald-500/10 text-emerald-700 dark:bg-emerald-500/18 dark:text-emerald-300"
                          : "bg-black/[0.05] text-[#6e6e73] dark:bg-white/[0.08] dark:text-[#98989d]"
                      }`}
                    >
                      {isActive ? "Activ" : "Oprit"}
                    </span>
                    <span className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                      Serie: {c.invoiceSeries} · Comenzi facturate: {Number(c.ordersCount || 0)}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                    <span className="truncate max-w-[260px] sm:max-w-[420px]">
                      Webhook: {webhookUrl}
                    </span>
                    <button
                      type="button"
                      onClick={() => copyValue(`url-${c.id}`, webhookUrl, "Webhook URL")}
                      title="Copiază Webhook URL"
                      aria-label="Copiază Webhook URL"
                      className="w-6 h-6 rounded-full apple-btn-glass inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer shrink-0"
                    >
                      {copiedId === `url-${c.id}` ? (
                        <Check className="w-3 h-3" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                    </button>

                    {c.webhookSecret && (
                      <>
                        <span>· Secret HMAC</span>
                        <button
                          type="button"
                          onClick={() =>
                            copyValue(`sec-${c.id}`, String(c.webhookSecret), "Secret HMAC")
                          }
                          title="Copiază Secret HMAC"
                          aria-label="Copiază Secret HMAC"
                          className="w-6 h-6 rounded-full apple-btn-glass inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer shrink-0"
                        >
                          {copiedId === `sec-${c.id}` ? (
                            <Check className="w-3 h-3" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                        </button>
                      </>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() =>
                      toggleMutation.mutate({ id: c.id, isActive: !isActive })
                    }
                    title={isActive ? "Pauză conector" : "Activează conector"}
                    aria-label={isActive ? "Pauză conector" : "Activează conector"}
                    className="w-8 h-8 rounded-full apple-btn-glass inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                  >
                    <Power className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeleteId(c.id)}
                    title="Șterge conector"
                    aria-label="Șterge conector"
                    className="w-8 h-8 rounded-full apple-btn-destructive-soft inline-flex items-center justify-center cursor-pointer touch-manipulation"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="bg-white dark:bg-[#1c1c1e] border border-black/[0.08] dark:border-white/[0.10] rounded-2xl max-w-md overscroll-contain font-sans tabular-nums">
          <DialogHeader>
            <DialogTitle className="text-[#1d1d1f] dark:text-[#f5f5f7]">
              Conectează Magazin WooCommerce / Shopify
            </DialogTitle>
          </DialogHeader>

          <div className="space-y-3 py-1">
            <div>
              <label className="block text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                Platformă
              </label>
              <div className="apple-segmented w-full grid grid-cols-2">
                <button
                  type="button"
                  data-active={platform === "woocommerce"}
                  onClick={() => setPlatform("woocommerce")}
                  className="apple-segmented-item py-1.5 text-[12.5px] font-semibold cursor-pointer"
                >
                  WooCommerce
                </button>
                <button
                  type="button"
                  data-active={platform === "shopify"}
                  onClick={() => setPlatform("shopify")}
                  className="apple-segmented-item py-1.5 text-[12.5px] font-semibold cursor-pointer"
                >
                  Shopify
                </button>
              </div>
            </div>

            <div>
              <label className="block text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                Denumire magazin
              </label>
              <input
                type="text"
                value={storeName}
                onChange={(e) => setStoreName(e.target.value)}
                placeholder="Ex: Magazin Principal"
                className="w-full h-9 px-3 rounded-xl bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[16px] md:text-[13px] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none"
              />
            </div>

            <div>
              <label className="block text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                URL magazin (opțional)
              </label>
              <input
                type="url"
                value={storeUrl}
                onChange={(e) => setStoreUrl(e.target.value)}
                placeholder="https://magazinul-tau.ro"
                className="w-full h-9 px-3 rounded-xl bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[16px] md:text-[13px] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none"
              />
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                  Serie facturare
                </label>
                <input
                  type="text"
                  value={invoiceSeries}
                  onChange={(e) => setInvoiceSeries(e.target.value.toUpperCase())}
                  className="w-full h-9 px-3 rounded-xl bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[16px] md:text-[13px] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none"
                />
              </div>
              <div>
                <label className="block text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                  Cotă TVA implicită (%)
                </label>
                <select
                  value={defaultVatRate}
                  onChange={(e) => setDefaultVatRate(e.target.value)}
                  className="w-full h-9 px-3 rounded-xl bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[16px] md:text-[13px] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none"
                >
                  <option value="21">21%</option>
                  <option value="11">11%</option>
                  <option value="19">19%</option>
                  <option value="9">9%</option>
                  <option value="0">0%</option>
                </select>
              </div>
            </div>

            <div className="flex items-center justify-between pt-1">
              <span className="text-[12.5px] text-[#1d1d1f] dark:text-[#f5f5f7]">
                Trimite factura automat pe email clientului
              </span>
              <Switch checked={autoSendEmail} onCheckedChange={setAutoSendEmail} />
            </div>

            <div className="flex items-center justify-between">
              <span className="text-[12.5px] text-[#1d1d1f] dark:text-[#f5f5f7]">
                Scade automat stocul după cod produs (SKU)
              </span>
              <Switch checked={deductStock} onCheckedChange={setDeductStock} />
            </div>
          </div>

          <DialogFooter className="gap-2">
            <button
              type="button"
              onClick={() => setCreateOpen(false)}
              className="h-9 px-4 rounded-full apple-btn-glass text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
            >
              Anulează
            </button>
            <button
              type="button"
              disabled={!storeName.trim() || createMutation.isPending}
              onClick={() =>
                createMutation.mutate({
                  platform,
                  storeName: storeName.trim(),
                  storeUrl: storeUrl.trim() || undefined,
                  invoiceSeries: invoiceSeries.trim() || "FACT",
                  defaultVatRate: Number(defaultVatRate) || 21,
                  autoSendEmail,
                  deductStock,
                })
              }
              className="apple-btn-prominent h-9 px-4 rounded-full text-white text-[12.5px] font-semibold inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
            >
              {createMutation.isPending && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>Salvează Conector</span>
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={deleteId !== null} onOpenChange={(o) => !o && setDeleteId(null)}>
        <AlertDialogContent className="bg-white dark:bg-[#1c1c1e] border border-black/[0.08] dark:border-white/[0.10] rounded-2xl">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-[#1d1d1f] dark:text-[#f5f5f7]">
              Ștergi conectorul e-Commerce?
            </AlertDialogTitle>
            <AlertDialogDescription className="text-[#6e6e73] dark:text-[#98989d]">
              Comenzile noi din acest magazin nu vor mai genera facturi automat. Facturile deja emise rămân neafectate.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-full apple-btn-glass text-[#1d1d1f] dark:text-[#f5f5f7]">
              Anulează
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => deleteId !== null && deleteMutation.mutate({ id: deleteId })}
              className="rounded-full bg-red-600 hover:bg-red-700 text-white"
            >
              Șterge conectorul
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
