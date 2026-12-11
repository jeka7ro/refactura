// Settings — RefacturaRO
// Company profile, multi-currency, multi-language, multi-country, invoice defaults

import { useState, useEffect, useRef, useMemo } from "react";
import { useLocation, useSearch } from "wouter";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  Building2,
  User,
  Users,
  UserPlus,
  Fingerprint,
  ScanFace,
  ShieldAlert,
  Globe,
  FileText,
  Bell,
  Mail,
  Send,
  Shield,
  Check,
  ChevronRight,
  Search,
  Loader2,
  AlertCircle,
  Upload,
  X,
  Palette,
  Plus,
  Trash2,
  Image as ImageIcon,
  Lock,
  ShieldCheck,
  KeyRound,
  Copy,
  ExternalLink,
  LayoutGrid,
  Database,
} from "lucide-react";
import { toast } from "sonner";
import { cn, cleanErrorMessage } from "@/lib/utils";
import {
  TEAM_ROLE_DEFINITIONS,
  formatWebAuthnError,
  getBiometricMethodLabel,
  getPasskeysAndTeamTrpc,
  isWebAuthnSupported,
  lockBiometricSessionNow,
  markBiometricSessionUnlocked,
  startBrowserPasskeyRegistration,
  type BiometricAppLockScope,
  type GranularTeamRole,
  type PasskeySummaryClient,
  type TeamMemberClient,
} from "@/lib/webauthnClient";
import {
  currencies,
  languages,
  countries,
  type Currency,
  type Language,
  type Country,
  type CompanySettings,
  type BankAccount,
} from "@/lib/store";
import { trpc } from "@/lib/trpc";

const tabs = [
  { id: "company", label: "Firmă", icon: Building2 },
  { id: "pf", label: "Persoană Fizică", icon: User },
  { id: "invoicing", label: "Facturare", icon: FileText },
  { id: "appearance", label: "Aspect", icon: Palette },
  { id: "localization", label: "Localizare", icon: Globe },
  { id: "notifications", label: "Notificări", icon: Bell },
  { id: "security", label: "Securitate", icon: Shield },
  { id: "team", label: "Echipă & Roluri", icon: Users },
  { id: "accountant", label: "Portal Contabil", icon: ShieldCheck },
  { id: "gdpr", label: "GDPR & Date", icon: Shield },
];

function parseBankAccountsFromSettings(parsedSettings: any): BankAccount[] {
  const accounts: BankAccount[] = [];
  if (
    parsedSettings?.bankAccounts &&
    Array.isArray(parsedSettings.bankAccounts) &&
    parsedSettings.bankAccounts.length > 0
  ) {
    accounts.push(...parsedSettings.bankAccounts.map((a: any) => ({ ...a })));
  } else {
    accounts.push({
      id: "acc_ron",
      currency: "RON",
      iban: parsedSettings?.iban || "",
      bank: parsedSettings?.bank || "",
      isDefault: true,
    });
    if (parsedSettings?.ibanEur) {
      accounts.push({
        id: "acc_eur",
        currency: "EUR",
        iban: parsedSettings.ibanEur,
        bank: parsedSettings.bankEur || "",
        isDefault: false,
      });
    }
  }
  if (accounts.length > 0) {
    accounts[0] = { ...accounts[0], currency: "RON", isDefault: true };
  }
  return accounts;
}

export default function Settings() {
  const [location, setLocation] = useLocation();
  const search = useSearch();
  const [activeTab, setActiveTab] = useState(() => {
    try {
      const qTab = new URLSearchParams(search || window.location.search).get("tab");
      if (qTab && tabs.some((t) => t.id === qTab)) return qTab;
    } catch {}
    return "company";
  });

  useEffect(() => {
    try {
      const qTab = new URLSearchParams(search || window.location.search).get("tab");
      if (qTab && tabs.some((t) => t.id === qTab)) {
        setActiveTab(qTab);
      }
    } catch {}
  }, [location, search]);
  const { data: currentTenantData, isLoading: isLoadingTenants } =
    trpc.tenants.current.useQuery();
  const { data: entityPair } = trpc.tenants.getEntityPair.useQuery();
  const hasAutoSelectedTabRef = useRef(false);
  useEffect(() => {
    if (hasAutoSelectedTabRef.current || !entityPair) return;
    try {
      const qTab = new URLSearchParams(window.location.search).get("tab");
      if (qTab) {
        hasAutoSelectedTabRef.current = true;
        return;
      }
    } catch {}
    hasAutoSelectedTabRef.current = true;
    if (entityPair.activeType === "pf") {
      setActiveTab("pf");
    }
  }, [entityPair?.activeType]);

  const currentTenant = useMemo(() => {
    if (currentTenantData) return { tenants: currentTenantData };
    return null;
  }, [currentTenantData]);
  const firmData = useMemo(
    () =>
      entityPair?.pj ||
      (entityPair?.activeType !== "pf" ? currentTenantData : null),
    [entityPair, currentTenantData]
  );

  const switchingToTypeRef = useRef<"pj" | "pf">("pj");

  const applyTenantSessionAndNavigate = (
    token?: string,
    targetTenantId?: number,
    targetType?: "pj" | "pf",
    successMsg?: string
  ) => {
    if (token) {
      localStorage.setItem("authToken", token);
    }
    try {
      localStorage.removeItem("tenant-theme-color");
      const savedPinEntries: [string, string][] = [];
      for (let i = 0; i < sessionStorage.length; i++) {
        const k = sessionStorage.key(i);
        if (k && k.startsWith("smart_invoice_unlocked_pin_")) {
          const v = sessionStorage.getItem(k);
          if (v) savedPinEntries.push([k, v]);
        }
      }
      sessionStorage.clear();
      for (const [k, v] of savedPinEntries) {
        sessionStorage.setItem(k, v);
      }
      if (
        targetTenantId &&
        sessionStorage.getItem(`smart_invoice_unlocked_pin_${targetTenantId}`) === "true"
      ) {
        sessionStorage.setItem("smart_invoice_pin_session_unlocked", String(targetTenantId));
      }
    } catch {}
    if (successMsg) {
      toast.success(successMsg);
    }
    window.location.href = targetType === "pf" ? "/setari?tab=pf" : "/setari?tab=company";
  };

  const switchTenantMutation = trpc.tenants.switchTenant.useMutation({
    onSuccess: (data) => {
      applyTenantSessionAndNavigate(
        data?.token,
        data?.tenantId,
        switchingToTypeRef.current,
        "Profilul activ a fost schimbat."
      );
    },
    onError: (err: any) => {
      toast.error(err?.message || "Eroare la schimbarea profilului.");
    },
  });

  const [logoBase64, setLogoBase64] = useState<string>("");
  const [logoHasBackground, setLogoHasBackground] = useState<boolean>(false);
  const [logoBgColor, setLogoBgColor] = useState<string>("#0f172a");
  const logoInputRef = useRef<HTMLInputElement>(null);

  const THEMES = [
    { id: "blue", label: "Albastru", color: "#2563eb" },
    { id: "teal", label: "Teal", color: "#0d9488" },
    { id: "green", label: "Verde", color: "#16a34a" },
    { id: "rose", label: "Roz", color: "#e11d48" },
    { id: "violet", label: "Violet", color: "#7c3aed" },
    { id: "navy", label: "Navy", color: "#003366" },
  ] as const;
  type ThemeId = (typeof THEMES)[number]["id"] | "custom";

  const INVOICE_TEMPLATES = [
    { id: "classic", label: "Clasic", desc: "Header înhăt, tabel cu borduri" },
    { id: "modern", label: "Modern", desc: "Bandă navy, badge albastru" },
    { id: "minimal", label: "Minimal", desc: "Design curat, linii subtile" },
  ] as const;
  type TemplateId = (typeof INVOICE_TEMPLATES)[number]["id"];

  const [activeTheme, setActiveTheme] = useState<ThemeId>(
    () => (localStorage.getItem("app-theme") as ThemeId) ?? "green"
  );
  const [themeColor, setThemeColor] = useState<string>(() => {
    const fromStorage = localStorage.getItem("tenant-theme-color");
    if (fromStorage) return fromStorage;
    const savedTheme = (localStorage.getItem("app-theme") as ThemeId) || "green";
    return THEMES.find(t => t.id === savedTheme)?.color || "#16a34a";
  });
  const [activeTemplate, setActiveTemplate] = useState<TemplateId>(() => {
    const saved = localStorage.getItem("invoice-template") as TemplateId;
    return saved === "modern" ? "classic" : (saved ?? "classic");
  });

  const isCustomColor = useMemo(
    () => !THEMES.some(t => t.color.toLowerCase() === themeColor.toLowerCase()),
    [themeColor]
  );

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", activeTheme);
    localStorage.setItem("app-theme", activeTheme);
  }, [activeTheme]);

  useEffect(() => {
    localStorage.setItem("invoice-template", activeTemplate);
  }, [activeTemplate]);

  const saveAppearance = async (
    newTheme: ThemeId,
    newColor: string,
    newTemplate: TemplateId = activeTemplate
  ) => {
    setActiveTheme(newTheme);
    setThemeColor(newColor);
    setActiveTemplate(newTemplate);
    document.documentElement.setAttribute("data-theme", newTheme);
    localStorage.setItem("app-theme", newTheme);
    localStorage.setItem("tenant-theme-color", newColor);
    localStorage.setItem("invoice-template", newTemplate);

    if (newColor) {
      document.documentElement.style.setProperty("--primary", newColor);
      document.documentElement.style.setProperty("--sidebar-primary", newColor);
      document.documentElement.style.setProperty("--color-primary", newColor);
      document.documentElement.style.setProperty("--tenant-theme-color", newColor);
    }

    try {
      let parsed: any = {};
      try {
        const rawSettings =
          currentTenant?.tenants?.settings ||
          (currentTenant as any)?.settings ||
          "{}";
        parsed = typeof rawSettings === "string" ? JSON.parse(rawSettings) : rawSettings;
      } catch {}

      parsed.theme = newTheme;
      parsed.themeColor = newColor;
      parsed.invoiceTemplate = newTemplate;

      await updateSettingsMutation.mutateAsync({
        settings: JSON.stringify(parsed),
      });

      await utils.tenants.current.invalidate();
      await utils.tenants.list.invalidate();
      toast.success("Culoare și aspect salvate", { id: "appearance-saved" });
    } catch (e: any) {
      console.error("Eroare la salvarea aspectului:", e);
    }
  };

  const [settings, setSettings] = useState<CompanySettings>(() => ({
    name: "",
    cui: "",
    regCom: "",
    address: "",
    city: "",
    county: "",
    country: "RO",
    email: "",
    phone: "",
    iban: "",
    bank: "",
    defaultCurrency: "RON",
    defaultLanguage: "ro",
    defaultVatRate: 21,
    invoicePrefix: "INV",
    invoiceStartNumber: 1,
    defaultDueDays: 7,
    defaultMarkupPercent: 20,
  }));

  const [bankAccounts, setBankAccounts] = useState<BankAccount[]>([
    {
      id: "ron-1",
      currency: "RON",
      iban: "",
      bank: "",
      isDefault: true,
    },
  ]);

  const [pfLastName, setPfLastName] = useState("");
  const [pfFirstName, setPfFirstName] = useState("");
  const [pfCnp, setPfCnp] = useState("");
  const [pfEmail, setPfEmail] = useState("");
  const [pfPhone, setPfPhone] = useState("");
  const [pfAddress, setPfAddress] = useState("");
  const [pfCity, setPfCity] = useState("");
  const [pfCountry, setPfCountry] = useState<Country>("RO");
  const [pfBankAccounts, setPfBankAccounts] = useState<BankAccount[]>([
    {
      id: "pf-ron-1",
      currency: "RON",
      iban: "",
      bank: "",
      isDefault: true,
    },
  ]);

  // Update company (PJ) settings when company tenant data is loaded
  useEffect(() => {
    if (firmData) {
      let parsedSettings: any = {};
      try {
        if (firmData.settings) {
          parsedSettings = JSON.parse(firmData.settings);
        }
      } catch {}

      setSettings({
        regCom: "",
        city: "",
        county: "",
        country: "RO",
        iban: "",
        bank: "",
        defaultCurrency: "RON",
        defaultLanguage: "ro",
        defaultVatRate: 21,
        invoicePrefix: "INV",
        invoiceStartNumber: 1,
        defaultDueDays: 7,
        defaultMarkupPercent: 20,
        ...parsedSettings,
        name: firmData.name || "",
        email: firmData.email || "",
        phone: firmData.phone || "",
        address: firmData.address || "",
        cui: firmData.cui || "",
      });

      setBankAccounts(parseBankAccountsFromSettings(parsedSettings));
      setLogoBase64(parsedSettings.logoBase64 || "");
      setLogoHasBackground(Boolean(parsedSettings.logoHasBackground));
      setLogoBgColor(parsedSettings.logoBgColor || "#0f172a");
    }
  }, [firmData?.id, firmData?.settings, firmData?.name]);

  // Keep active theme / template in sync with the active workspace
  useEffect(() => {
    if (currentTenant?.tenants?.settings) {
      let parsedSettings: any = {};
      try {
        parsedSettings = JSON.parse(currentTenant.tenants.settings);
      } catch {}
      if (parsedSettings.theme) {
        setActiveTheme(parsedSettings.theme as ThemeId);
        document.documentElement.setAttribute("data-theme", parsedSettings.theme);
        localStorage.setItem("app-theme", parsedSettings.theme);
      }
      if (parsedSettings.themeColor) {
        setThemeColor(parsedSettings.themeColor);
        localStorage.setItem("tenant-theme-color", parsedSettings.themeColor);
        document.documentElement.style.setProperty("--primary", parsedSettings.themeColor);
        document.documentElement.style.setProperty("--sidebar-primary", parsedSettings.themeColor);
        document.documentElement.style.setProperty("--color-primary", parsedSettings.themeColor);
        document.documentElement.style.setProperty("--tenant-theme-color", parsedSettings.themeColor);
      } else if (parsedSettings.theme) {
        const found = THEMES.find(t => t.id === parsedSettings.theme);
        if (found) {
          setThemeColor(found.color);
          localStorage.setItem("tenant-theme-color", found.color);
          document.documentElement.style.setProperty("--primary", found.color);
          document.documentElement.style.setProperty("--sidebar-primary", found.color);
          document.documentElement.style.setProperty("--color-primary", found.color);
          document.documentElement.style.setProperty("--tenant-theme-color", found.color);
        }
      }
      if (parsedSettings.invoiceTemplate) {
        const tmpl = parsedSettings.invoiceTemplate === "modern" ? "classic" : parsedSettings.invoiceTemplate;
        setActiveTemplate(tmpl as TemplateId);
        localStorage.setItem("invoice-template", tmpl);
      }
    }
  }, [currentTenant?.tenants?.id, currentTenant?.tenants?.settings]);

  // Hydrate separate Persoana Fizica tab ONLY from paired PF profile (empty if not created yet)
  useEffect(() => {
    const pfRow = entityPair?.pf;
    if (!pfRow) {
      setPfLastName("");
      setPfFirstName("");
      setPfCnp("");
      setPfEmail("");
      setPfPhone("");
      setPfAddress("");
      setPfCity("");
      setPfCountry("RO");
      setPfBankAccounts([
        { id: "acc_ron", currency: "RON", iban: "", bank: "", isDefault: true },
      ]);
      return;
    }
    let parsedPf: any = {};
    try {
      if (pfRow.settings) {
        parsedPf = JSON.parse(pfRow.settings);
      }
    } catch {}
    if (parsedPf.lastName || parsedPf.firstName) {
      setPfLastName(parsedPf.lastName || "");
      setPfFirstName(parsedPf.firstName || "");
    } else {
      const rawFull = (pfRow.name || "").trim();
      const spaceIdx = rawFull.indexOf(" ");
      if (spaceIdx > 0) {
        setPfLastName(rawFull.slice(0, spaceIdx).trim());
        setPfFirstName(rawFull.slice(spaceIdx + 1).trim());
      } else {
        setPfLastName(rawFull);
        setPfFirstName("");
      }
    }
    setPfCnp(pfRow.cui || "");
    setPfEmail(pfRow.email || "");
    setPfPhone(pfRow.phone || "");
    setPfAddress(pfRow.address || "");
    setPfCity(parsedPf.city || "");
    setPfCountry((parsedPf.country as Country) || "RO");
    setPfBankAccounts(parseBankAccountsFromSettings(parsedPf));
  }, [entityPair?.pf?.id, entityPair?.pf?.settings, entityPair?.pf?.name]);

  const addBankAccountFor = (
    setter: React.Dispatch<React.SetStateAction<BankAccount[]>>,
    curr: string = "EUR"
  ) => {
    setter(prev => [
      ...prev,
      {
        id: "acc_" + Date.now() + "_" + Math.floor(Math.random() * 10000),
        currency: curr,
        iban: "",
        bank: "",
        isDefault: false,
      },
    ]);
  };

  const updateBankAccountFor = (
    setter: React.Dispatch<React.SetStateAction<BankAccount[]>>,
    index: number,
    field: keyof BankAccount,
    val: any
  ) => {
    setter(prev =>
      prev.map((acc, i) => (i === index ? { ...acc, [field]: val } : acc))
    );
  };

  const removeBankAccountFor = (
    setter: React.Dispatch<React.SetStateAction<BankAccount[]>>,
    index: number
  ) => {
    setter(prev => {
      const filtered = prev.filter((_, i) => i !== index);
      if (filtered.length === 0) {
        return [{ id: "acc_ron", currency: "RON", iban: "", bank: "", isDefault: true }];
      }
      return filtered;
    });
  };

  const [saving, setSaving] = useState(false);
  const [savingPf, setSavingPf] = useState(false);
  const [cuiLookupLoading, setCuiLookupLoading] = useState(false);
  const [cuiLookupError, setCuiLookupError] = useState("");

  const lookupCui = async () => {
    const cui = settings.cui.replace(/^RO/i, "").replace(/\s/g, "");
    if (!cui || cui.length < 2) return;
    setCuiLookupLoading(true);
    setCuiLookupError("");
    try {
      const res = await fetch(`/api/anaf/${cui}`);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setCuiLookupError(err.error || "CUI-ul nu a fost găsit în ANAF.");
        return;
      }
      const data = await res.json();
      if (data?.denumire) update("name", data.denumire);
      if (data?.adresa) update("address", data.adresa);
      if (data?.judet) update("city", data.judet);
      if (data?.nrRegCom) update("regCom", data.nrRegCom);
      if (data?.telefon) update("phone", data.telefon);
    } catch {
      setCuiLookupError("Eroare la căutare. Verificați conexiunea.");
    } finally {
      setCuiLookupLoading(false);
    }
  };

  const utils = trpc.useUtils();
  const updateSettingsMutation = trpc.tenants.updateSettings.useMutation();
  const upsertPfMutation = trpc.tenants.upsertPersonalProfile.useMutation();
  const exportDataMutation = trpc.gdpr.exportData.useMutation();
  const deleteAccountMutation = trpc.gdpr.deleteAccount.useMutation();
  const changePasswordMutation = trpc.auth.changePassword.useMutation();

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [showPasswordForm, setShowPasswordForm] = useState(false);

  const handleSave = async () => {
    const cleanCode = String(settings.cui || "").replace(/\s+/g, "");
    setSaving(true);
    try {
      const primaryRon = bankAccounts.find(a => a.currency === "RON") || bankAccounts[0];
      const primaryEur = bankAccounts.find(a => a.currency === "EUR");

      let existingParsed: Record<string, any> = {};
      try {
        if (firmData?.settings) {
          existingParsed = JSON.parse(String(firmData.settings));
        }
      } catch {}

      const settingsStr = JSON.stringify({
        ...existingParsed,
        entityType: "pj",
        regCom: settings.regCom,
        city: settings.city,
        county: settings.county,
        country: settings.country,
        iban: primaryRon?.iban || settings.iban,
        bank: primaryRon?.bank || settings.bank,
        ibanEur: primaryEur?.iban || "",
        bankEur: primaryEur?.bank || "",
        bankAccounts: bankAccounts,
        defaultCurrency: settings.defaultCurrency,
        defaultLanguage: settings.defaultLanguage,
        defaultVatRate: settings.defaultVatRate,
        invoicePrefix: settings.invoicePrefix,
        invoiceStartNumber: settings.invoiceStartNumber,
        defaultDueDays: settings.defaultDueDays,
        defaultMarkupPercent: settings.defaultMarkupPercent,
        logoBase64: logoBase64 || "",
        logoHasBackground: Boolean(logoHasBackground),
        logoBgColor: logoBgColor || "#0f172a",
        theme: activeTheme,
        themeColor: themeColor,
        invoiceTemplate: activeTemplate,
      });

      await updateSettingsMutation.mutateAsync({
        name: settings.name,
        cui: cleanCode,
        email: settings.email,
        phone: settings.phone,
        address: settings.address,
        settings: settingsStr,
        targetTenantId: firmData?.id,
      });

      await Promise.all([
        utils.tenants.current.invalidate(),
        utils.tenants.getEntityPair.invalidate(),
        utils.tenants.list.invalidate(),
        utils.auth.me.invalidate(),
      ]);

      toast.success("Setări salvate", {
        description: "Modificările au fost aplicate",
      });
    } catch (e: any) {
      toast.error("Eroare la salvare", { description: e.message });
    } finally {
      setSaving(false);
    }
  };

  const handleSavePf = async () => {
    const cleanLastName = pfLastName.trim();
    const cleanFirstName = pfFirstName.trim();
    const cleanCnp = pfCnp.replace(/\s+/g, "");
    if (!cleanLastName) {
      toast.error("Introduceți numele de familie.");
      return;
    }
    if (!cleanFirstName) {
      toast.error("Introduceți prenumele.");
      return;
    }
    if (!/^\d{13}$/.test(cleanCnp)) {
      toast.error("CNP-ul trebuie să conțină exact 13 cifre.");
      return;
    }
    setSavingPf(true);
    try {
      const shouldSwitchImmediately = !entityPair?.pf;
      const res = await upsertPfMutation.mutateAsync({
        lastName: cleanLastName,
        firstName: cleanFirstName,
        cnp: cleanCnp,
        email: pfEmail.trim() || undefined,
        phone: pfPhone.trim() || undefined,
        address: pfAddress.trim() || undefined,
        city: pfCity.trim() || undefined,
        country: pfCountry || "RO",
        bankAccounts: pfBankAccounts,
        switchToPf: shouldSwitchImmediately,
      });

      if (res?.token) {
        applyTenantSessionAndNavigate(
          res.token,
          res.pfTenantId,
          "pf",
          "Profilul de Persoană Fizică a fost salvat și activat."
        );
        return;
      }

      await Promise.all([
        utils.tenants.getEntityPair.invalidate(),
        utils.tenants.current.invalidate(),
        utils.auth.me.invalidate(),
      ]);
      toast.success("Datele de Persoană Fizică au fost salvate.");
    } catch (e: any) {
      toast.error("Eroare la salvarea profilului", { description: e?.message });
    } finally {
      setSavingPf(false);
    }
  };

  const update = (key: keyof CompanySettings, value: any) => {
    setSettings(prev => ({ ...prev, [key]: value }));
  };

  const handleExportData = async () => {
    try {
      toast.loading("Pregătim arhiva ta...", { id: "export" });
      const data = await exportDataMutation.mutateAsync();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `smart-erp-gdpr-export-${new Date().toISOString().split('T')[0]}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      toast.success("Datele au fost descărcate cu succes!", { id: "export" });
    } catch (e: any) {
      toast.error("Eroare la exportul datelor.", { id: "export" });
    }
  };

  const [showDeleteAccountDialog, setShowDeleteAccountDialog] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState("");

  const handleDeleteAccount = async () => {
    if (deleteConfirmText !== "STERGE") {
      toast.error("Confirmare incorectă. Contul NU a fost șters.");
      return;
    }
    try {
      await deleteAccountMutation.mutateAsync();
      setShowDeleteAccountDialog(false);
      localStorage.removeItem("authToken");
      window.location.href = "/";
    } catch (e: any) {
      toast.error(e?.message || "A apărut o eroare la ștergerea contului.");
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassword !== confirmNewPassword) {
      toast.error("Parola nouă nu coincide cu confirmarea.");
      return;
    }
    if (newPassword.length < 8) {
      toast.error("Parola nouă trebuie să aibă minim 8 caractere.");
      return;
    }
    try {
      await changePasswordMutation.mutateAsync({ currentPassword, newPassword });
      toast.success("Parola a fost schimbată cu succes!");
      setShowPasswordForm(false);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmNewPassword("");
    } catch (err) {
      toast.error((err as Error).message || "A apărut o eroare la schimbarea parolei.");
    }
  };

  // Cod PIN de acces companie
  const { data: pinStatus, refetch: refetchPinStatus } = trpc.tenants.getPinStatus.useQuery();
  const setPinMutation = trpc.tenants.setPin.useMutation();
  const disablePinMutation = trpc.tenants.disablePin.useMutation();

  // Apple Passkeys (Face ID / Touch ID) & Echipă / Roluri pe Firmă
  const { data: currentAccount } = trpc.auth.me.useQuery();
  const passkeysTrpc = getPasskeysAndTeamTrpc(trpc);
  const biometricInfo = useMemo(() => getBiometricMethodLabel(), []);
  const webAuthnSupported = useMemo(() => isWebAuthnSupported(), []);
  const BiometricDeviceIcon =
    biometricInfo.kind === "faceId" ? ScanFace : Fingerprint;

  const [passkeyDeviceName, setPasskeyDeviceName] = useState(
    () => getBiometricMethodLabel().deviceDefaultName
  );
  const [isRegisteringPasskey, setIsRegisteringPasskey] = useState(false);
  const [passkeyToDelete, setPasskeyToDelete] =
    useState<PasskeySummaryClient | null>(null);

  const {
    data: myPasskeys,
    isLoading: isLoadingPasskeys,
    refetch: refetchMyPasskeys,
  } = passkeysTrpc.listMyPasskeys.useQuery(undefined, {
    enabled: activeTab === "security",
  });
  const beginPasskeyRegMutation =
    passkeysTrpc.beginPasskeyRegistration.useMutation();
  const finishPasskeyRegMutation =
    passkeysTrpc.finishPasskeyRegistration.useMutation();
  const deleteMyPasskeyMutation = passkeysTrpc.deleteMyPasskey.useMutation();
  const {
    data: biometricLockSettings,
    refetch: refetchBiometricLockSettings,
  } = passkeysTrpc.getBiometricLockSettings.useQuery(undefined, {
    enabled: activeTab === "security",
  });
  const updateBiometricLockMutation =
    passkeysTrpc.updateBiometricLockSettings.useMutation();

  const {
    data: myTeamPerms,
    isLoading: isLoadingTeamPerms,
  } = passkeysTrpc.myPermissions.useQuery(undefined, {
    enabled: activeTab === "team" || activeTab === "security",
  });

  const {
    data: teamMembers,
    isLoading: isLoadingTeamMembers,
    refetch: refetchTeamMembers,
  } = passkeysTrpc.listTeamMembers.useQuery(undefined, {
    enabled:
      activeTab === "team" && Boolean(myTeamPerms?.canManageTeamAndSecurity),
  });

  const addTeamMemberMutation = passkeysTrpc.addTeamMember.useMutation();

  // Notificări Email & Clopoțel Scadențe Facturi (Proprietar + Memento Clienți)
  const billingAutomationTrpc = (trpc as any).billingAutomation;
  const {
    data: ownerOverdueData,
    isLoading: isLoadingOwnerOverdue,
    refetch: refetchOwnerOverdue,
  } = billingAutomationTrpc.getOwnerOverdueAlertConfig.useQuery(undefined, {
    enabled: activeTab === "notifications",
  });
  const saveOwnerOverdueMut =
    billingAutomationTrpc.saveOwnerOverdueAlertConfig.useMutation();
  const sendOwnerOverdueNowMut =
    billingAutomationTrpc.sendOwnerOverdueDigestNow.useMutation();

  const {
    data: clientReminderCfg,
    refetch: refetchClientReminderCfg,
  } = billingAutomationTrpc.getReminderConfig.useQuery(undefined, {
    enabled: activeTab === "notifications",
  });
  const saveClientReminderMut =
    billingAutomationTrpc.saveReminderConfig.useMutation();

  const [ownerNotifEmail, setOwnerNotifEmail] = useState("");
  const [ownerBeforeDays, setOwnerBeforeDays] = useState("2");
  const [ownerOverdueCsv, setOwnerOverdueCsv] = useState("1,3,7,15,30");
  const [ownerEmailHydrated, setOwnerEmailHydrated] = useState(false);

  const [clientRemEnabled, setClientRemEnabled] = useState(false);
  const [clientRemBeforeDays, setClientRemBeforeDays] = useState("2");
  const [clientRemOverdueCsv, setClientRemOverdueCsv] = useState("3,7,15");
  const [clientRemCcAccountant, setClientRemCcAccountant] = useState(false);

  useEffect(() => {
    const cfg = ownerOverdueData?.config;
    if (!cfg) return;
    if (!ownerEmailHydrated || cfg.recipientEmail) {
      setOwnerNotifEmail(cfg.recipientEmail || "");
      setOwnerEmailHydrated(true);
    }
    setOwnerBeforeDays(String(cfg.remindBeforeDays ?? 2));
    setOwnerOverdueCsv(String(cfg.overdueDaysCsv || "1,3,7,15,30"));
  }, [ownerOverdueData?.config]);

  useEffect(() => {
    if (!clientReminderCfg) return;
    setClientRemEnabled(Boolean(clientReminderCfg.enabled));
    setClientRemBeforeDays(String(clientReminderCfg.remindBeforeDays ?? 2));
    setClientRemOverdueCsv(String(clientReminderCfg.overdueDaysCsv || "3,7,15"));
    setClientRemCcAccountant(Boolean(clientReminderCfg.ccAccountant));
  }, [clientReminderCfg]);

  const handlePatchOwnerOverdue = async (
    patch: Record<string, any>,
    successToast?: string
  ) => {
    try {
      const cleanEmail = ownerNotifEmail.trim();
      const parsedBefore = Math.max(
        0,
        Math.min(60, parseInt(ownerBeforeDays, 10) || 0)
      );
      await saveOwnerOverdueMut.mutateAsync({
        recipientEmail: cleanEmail || undefined,
        remindBeforeDays: parsedBefore,
        overdueDaysCsv: ownerOverdueCsv.trim() || "1,3,7,15,30",
        ...patch,
      });
      await Promise.all([
        refetchOwnerOverdue(),
        utils.smartAlerts.listSmartAlerts.invalidate(),
      ]);
      if (successToast) {
        toast.success(successToast);
      }
    } catch (err) {
      toast.error(
        cleanErrorMessage(
          err,
          "Nu s-au putut salva setările de notificare."
        )
      );
    }
  };

  const handleSendOwnerDigestNow = async () => {
    const cleanEmail = ownerNotifEmail.trim();
    if (!cleanEmail || !cleanEmail.includes("@")) {
      toast.error("Introdu o adresă de email validă pentru notificare.");
      return;
    }
    try {
      const res = await sendOwnerOverdueNowMut.mutateAsync({
        recipientEmail: cleanEmail,
        origin:
          typeof window !== "undefined" ? window.location.origin : undefined,
      });
      await Promise.all([
        refetchOwnerOverdue(),
        utils.smartAlerts.listSmartAlerts.invalidate(),
      ]);
      toast.success(
        `Sumarul scadențelor a fost trimis pe ${res.recipientEmail} (${res.overdueEmittedCount} emise restante, ${res.overdueSuppliersCount} furnizori, ${res.dueSoonCount} apropiate).`
      );
    } catch (err) {
      toast.error(
        cleanErrorMessage(
          err,
          "Eroare la trimiterea emailului de notificare."
        )
      );
    }
  };

  const handleSaveClientReminders = async (nextEnabledOverride?: boolean) => {
    const nextEnabled =
      nextEnabledOverride !== undefined ? nextEnabledOverride : clientRemEnabled;
    try {
      const res = await saveClientReminderMut.mutateAsync({
        enabled: nextEnabled,
        remindBeforeDays: Math.max(
          0,
          Math.min(60, parseInt(clientRemBeforeDays, 10) || 0)
        ),
        overdueDaysCsv: clientRemOverdueCsv.trim() || "3,7,15",
        ccAccountant: clientRemCcAccountant,
      });
      setClientRemEnabled(nextEnabled);
      if (res?.overdueDaysCsv) {
        setClientRemOverdueCsv(res.overdueDaysCsv);
      }
      await refetchClientReminderCfg();
      toast.success(
        nextEnabled
          ? "Memento-urile automate pe email către clienți au fost activate."
          : "Memento-urile automate către clienți au fost actualizate."
      );
    } catch (err) {
      toast.error(
        cleanErrorMessage(
          err,
          "Eroare la salvarea regulilor de memento către clienți."
        )
      );
    }
  };
  const updateTeamMemberRoleMutation =
    passkeysTrpc.updateTeamMemberRole.useMutation();
  const toggleTeamMemberActiveMutation =
    passkeysTrpc.toggleTeamMemberActive.useMutation();

  const [showAddMemberDialog, setShowAddMemberDialog] = useState(false);
  const [newMemberName, setNewMemberName] = useState("");
  const [newMemberEmail, setNewMemberEmail] = useState("");
  const [newMemberRole, setNewMemberRole] =
    useState<GranularTeamRole>("facturare");
  const [newMemberPassword, setNewMemberPassword] = useState("");
  const [addMemberError, setAddMemberError] = useState("");
  const [updatingMembershipId, setUpdatingMembershipId] = useState<
    number | null
  >(null);

  const formatRoTimestamp = (iso: string | null | undefined): string => {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "—";
    return d.toLocaleString("ro-RO", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  };

  const handleRegisterPasskey = async () => {
    setIsRegisteringPasskey(true);
    try {
      const cleanName =
        passkeyDeviceName.trim() || biometricInfo.deviceDefaultName;
      const options = await beginPasskeyRegMutation.mutateAsync({
        deviceName: cleanName,
      });
      const attestation = await startBrowserPasskeyRegistration(options);
      await finishPasskeyRegMutation.mutateAsync({
        ...attestation,
        deviceName: cleanName,
      });
      const currentAccId = Number(
        (currentAccount as any)?.accountId || currentAccount?.id || 0
      );
      if (currentAccId > 0) {
        markBiometricSessionUnlocked(currentAccId);
      }
      await Promise.all([
        refetchMyPasskeys(),
        refetchBiometricLockSettings(),
        utils.auth.me.invalidate(),
      ]);
      toast.success(
        `${biometricInfo.shortLabel} a fost activat! Accesul de pe telefon și PWA este acum protejat cu ${biometricInfo.shortLabel}.`
      );
    } catch (err) {
      const parsed = formatWebAuthnError(
        err,
        `Nu s-a putut activa ${biometricInfo.shortLabel}.`
      );
      if (parsed.cancelled) {
        toast.info(parsed.message);
      } else {
        toast.error(cleanErrorMessage(err, parsed.message));
      }
    } finally {
      setIsRegisteringPasskey(false);
    }
  };

  const handleConfirmDeletePasskey = async () => {
    if (!passkeyToDelete) return;
    try {
      await deleteMyPasskeyMutation.mutateAsync({ id: passkeyToDelete.id });
      setPasskeyToDelete(null);
      await Promise.all([
        refetchMyPasskeys(),
        refetchBiometricLockSettings(),
        utils.auth.me.invalidate(),
      ]);
      toast.success("Cheia biometrică Passkey a fost revocată.");
    } catch (err) {
      toast.error(
        cleanErrorMessage(err, "Eroare la revocarea cheii Passkey.")
      );
    }
  };

  const handleAddTeamMember = async (e: React.FormEvent) => {
    e.preventDefault();
    setAddMemberError("");
    const cleanEmail = newMemberEmail.trim().toLowerCase();
    if (!cleanEmail) {
      setAddMemberError("Introduceți adresa de email a colegului.");
      return;
    }
    if (newMemberPassword.trim() && newMemberPassword.trim().length < 8) {
      setAddMemberError(
        "Parola inițială trebuie să conțină cel puțin 8 caractere."
      );
      return;
    }
    try {
      const res = await addTeamMemberMutation.mutateAsync({
        email: cleanEmail,
        displayName: newMemberName.trim() || undefined,
        initialPassword: newMemberPassword.trim() || undefined,
        teamRole: newMemberRole,
      });
      await refetchTeamMembers();
      setShowAddMemberDialog(false);
      setNewMemberName("");
      setNewMemberEmail("");
      setNewMemberPassword("");
      setNewMemberRole("facturare");
      toast.success(
        res.accountCreated
          ? `Contul pentru ${res.email} a fost creat și adăugat în echipă!`
          : `Colegul ${res.email} a fost asociat pe această firmă!`
      );
    } catch (err) {
      setAddMemberError(
        cleanErrorMessage(err, "Nu s-a putut adăuga colegul pe firmă.")
      );
    }
  };

  const handleChangeMemberRole = async (
    member: TeamMemberClient,
    nextRole: GranularTeamRole
  ) => {
    if (member.teamRole === nextRole) return;
    setUpdatingMembershipId(member.membershipId);
    try {
      await updateTeamMemberRoleMutation.mutateAsync({
        membershipId: member.membershipId,
        teamRole: nextRole,
      });
      await refetchTeamMembers();
      const roleDef = TEAM_ROLE_DEFINITIONS.find((r) => r.id === nextRole);
      toast.success(
        `Rol actualizat la "${roleDef?.shortBadge || nextRole}" pentru ${
          member.displayName || member.email
        }.`
      );
    } catch (err) {
      toast.error(
        cleanErrorMessage(err, "Nu s-a putut actualiza rolul colegului.")
      );
    } finally {
      setUpdatingMembershipId(null);
    }
  };

  const handleToggleMemberActive = async (member: TeamMemberClient) => {
    setUpdatingMembershipId(member.membershipId);
    try {
      const nextState = !member.isActive;
      await toggleTeamMemberActiveMutation.mutateAsync({
        membershipId: member.membershipId,
        isActive: nextState,
      });
      await refetchTeamMembers();
      toast.success(
        nextState
          ? `Acces reactivat pe firmă pentru ${member.displayName || member.email}.`
          : `Acces suspendat pe firmă pentru ${member.displayName || member.email}.`
      );
    } catch (err) {
      toast.error(
        cleanErrorMessage(err, "Nu s-a putut modifica starea accesului.")
      );
    } finally {
      setUpdatingMembershipId(null);
    }
  };

  const [pinFormMode, setPinFormMode] = useState<"idle" | "set" | "change" | "disable">("idle");
  const [pinCurrent, setPinCurrent] = useState("");
  const [pinNew, setPinNew] = useState("");
  const [pinConfirm, setPinConfirm] = useState("");
  const [pinError, setPinError] = useState("");

  const resetPinForm = () => {
    setPinFormMode("idle");
    setPinCurrent("");
    setPinNew("");
    setPinConfirm("");
    setPinError("");
  };

  const handleSavePin = async (e: React.FormEvent) => {
    e.preventDefault();
    setPinError("");

    if (pinFormMode === "change" && !pinCurrent.trim()) {
      setPinError("Introduceți codul PIN actual.");
      return;
    }

    if (!/^\d{4}$/.test(pinNew.trim())) {
      setPinError("Codul PIN trebuie să conțină exact 4 cifre.");
      return;
    }

    if (pinNew !== pinConfirm) {
      setPinError("Confirmarea codului PIN nu coincide.");
      return;
    }

    try {
      await setPinMutation.mutateAsync({
        pin: pinNew.trim(),
        currentPin: pinFormMode === "change" ? pinCurrent.trim() : undefined,
      });

      const tid = currentTenant?.tenants?.id || pinStatus?.tenantId || currentTenantData?.id;
      if (tid) {
        try {
          sessionStorage.setItem("smart_invoice_pin_session_unlocked", String(tid));
          sessionStorage.setItem(`smart_invoice_unlocked_pin_${tid}`, "true");
        } catch {}
      }

      await refetchPinStatus();
      resetPinForm();
      toast.success(
        pinFormMode === "change"
          ? "Codul PIN a fost modificat cu succes."
          : "Codul PIN a fost activat cu succes."
      );
    } catch (err: any) {
      setPinError(err.message || "A apărut o eroare la salvarea codului PIN.");
    }
  };

  const handleDisablePin = async (e: React.FormEvent) => {
    e.preventDefault();
    setPinError("");

    if (!pinCurrent.trim()) {
      setPinError("Introduceți codul PIN actual pentru confirmare.");
      return;
    }

    try {
      await disablePinMutation.mutateAsync({ pin: pinCurrent.trim() });
      try {
        sessionStorage.removeItem("smart_invoice_pin_session_unlocked");
        for (let i = sessionStorage.length - 1; i >= 0; i--) {
          const k = sessionStorage.key(i);
          if (
            k &&
            (k.startsWith("smart_invoice_unlocked_pin") ||
              k === "smart_invoice_pin_session_unlocked")
          ) {
            sessionStorage.removeItem(k);
          }
        }
      } catch {}
      await refetchPinStatus();
      resetPinForm();
      toast.success("Protecția cu cod PIN a fost dezactivată.");
    } catch (err: any) {
      setPinError(err.message || "Cod PIN incorect. Dezactivarea a eșuat.");
    }
  };

  // Portal Contabil
  const { data: accountantPortalConfig, refetch: refetchAccountantConfig } =
    trpc.tenants.getAccountantPortalConfig.useQuery();
  const updateAccountantConfigMutation =
    trpc.tenants.updateAccountantPortalConfig.useMutation();

  const [portalEnabled, setPortalEnabled] = useState(false);
  const [portalPin, setPortalPin] = useState("");
  const [portalSlug, setPortalSlug] = useState("");
  const [portalViewMode, setPortalViewMode] = useState<"modern" | "saga">("saga");
  const [isCopiedPortalLink, setIsCopiedPortalLink] = useState(false);

  useEffect(() => {
    if (accountantPortalConfig) {
      setPortalEnabled(accountantPortalConfig.enabled);
      setPortalSlug(accountantPortalConfig.customSlug || "");
      setPortalViewMode(
        accountantPortalConfig.defaultViewMode === "modern" ? "modern" : "saga"
      );
    }
  }, [accountantPortalConfig]);

  const portalShareUrl = useMemo(() => {
    const slug = (portalSlug || accountantPortalConfig?.customSlug || accountantPortalConfig?.token || "").trim();
    if (!slug) return "";
    const origin = typeof window !== "undefined" ? window.location.origin : "https://facturaspv.ro";
    return `${origin}/contabil/${slug}`;
  }, [portalSlug, accountantPortalConfig?.customSlug, accountantPortalConfig?.token]);

  const clearPortalLocalViewOverrides = () => {
    try {
      localStorage.removeItem("smart_invoice_accountant_view_mode");
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const k = sessionStorage.key(i);
        if (k && k.startsWith("smart_invoice_accountant_view_override_")) {
          sessionStorage.removeItem(k);
        }
      }
    } catch {}
  };

  const handleChangePortalViewMode = async (nextMode: "modern" | "saga") => {
    setPortalViewMode(nextMode);
    clearPortalLocalViewOverrides();
    try {
      await updateAccountantConfigMutation.mutateAsync({
        enabled: portalEnabled,
        defaultViewMode: nextMode,
      });
      await refetchAccountantConfig();
      toast.success(
        nextMode === "modern"
          ? "Portalul contabil se va deschide în Interfața Normală."
          : "Portalul contabil se va deschide în Interfața SAGA."
      );
    } catch (err: any) {
      toast.error(err?.message || "Eroare la salvarea modului de afișare.");
    }
  };

  const handleSavePortalConfig = async (regenerate: boolean = false, clearPin: boolean = false) => {
    try {
      clearPortalLocalViewOverrides();
      await updateAccountantConfigMutation.mutateAsync({
        enabled: portalEnabled,
        pin: portalPin ? portalPin.trim() : undefined,
        clearPin,
        customSlug: portalSlug ? portalSlug.trim() : undefined,
        regenerateToken: regenerate,
        defaultViewMode: portalViewMode,
      });
      await refetchAccountantConfig();
      setPortalPin("");
      toast.success(
        regenerate
          ? "Link-ul a fost regenerat!"
          : clearPin
          ? "Codul PIN a fost eliminat!"
          : "Setările portalului contabil au fost salvate!"
      );
    } catch (err: any) {
      toast.error(err?.message || "Eroare la salvarea setărilor portalului.");
    }
  };

  return (
    <div className="p-3 sm:p-5 max-w-full overflow-x-hidden space-y-4">
      {/* Header */}
      <div>
        <h1 className="text-[22px] sm:text-[26px] font-bold tracking-[-0.026em] text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight">
          Setări
        </h1>
      </div>

      <div className="flex gap-4 flex-col md:flex-row items-start">
        {/* Sidebar tabs */}
        <div className="w-full md:w-52 shrink-0 apple-surface p-2">
          <nav className="flex md:flex-col gap-1 overflow-x-auto no-scrollbar">
            {tabs.map(tab => {
              const Icon = tab.icon;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  style={
                    activeTab === tab.id
                      ? { backgroundColor: "var(--tenant-theme-color, " + (themeColor || "#0071e3") + ")" }
                      : undefined
                  }
                  className={`md:w-full shrink-0 flex items-center gap-2 px-3.5 py-2 rounded-full text-[12.5px] transition-all cursor-pointer ${
                    activeTab === tab.id
                      ? "text-white shadow-xs font-semibold"
                      : "font-medium text-[#6e6e73] dark:text-[#98989d] hover:text-[#1d1d1f] dark:hover:text-[#f5f5f7] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                  }`}
                >
                  <Icon className="w-3.5 h-3.5 shrink-0" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        {/* Content */}
        <div className="flex-1 space-y-4 min-w-0 w-full">
          {/* Company tab */}
          {activeTab === "company" && (
            <div className="apple-surface p-5 sm:p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-[15px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                  Date firmă
                </h2>
                {entityPair?.pf && (
                  entityPair.activeType === "pj" ? (
                    <button
                      type="button"
                      disabled={switchTenantMutation.isPending}
                      onClick={() => {
                        switchingToTypeRef.current = "pf";
                        switchTenantMutation.mutate({ tenantId: Number(entityPair.pf!.id) });
                      }}
                      className="apple-btn-glass px-3 h-8 text-[12px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <User className="w-3.5 h-3.5" />
                      <span>Comută pe {entityPair.pf.name} (PF)</span>
                    </button>
                  ) : entityPair.pj ? (
                    <button
                      type="button"
                      disabled={switchTenantMutation.isPending}
                      onClick={() => {
                        switchingToTypeRef.current = "pj";
                        switchTenantMutation.mutate({ tenantId: Number(entityPair.pj!.id) });
                      }}
                      className="apple-btn-glass px-3 h-8 text-[12px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <Building2 className="w-3.5 h-3.5" />
                      <span>Activează firmă ({entityPair.pj.name})</span>
                    </button>
                  ) : null
                )}
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <SettingField
                  label="Denumire firmă"
                  value={settings.name}
                  onChange={v => update("name", v)}
                  placeholder="ConstructMaster SRL"
                  autocomplete="organization"
                />
                {/* CUI with ANAF lookup */}
                <div>
                  <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
                    CUI / CIF
                  </label>
                  <div className="flex gap-2">
                    <input
                      value={settings.cui}
                      onChange={e => {
                        update("cui", e.target.value);
                        setCuiLookupError("");
                      }}
                      onKeyDown={e => e.key === "Enter" && lookupCui()}
                      placeholder="RO12345678"
                      autoComplete="off"
                      className="flex-1 min-w-0 px-3 h-9 text-[13px] rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-[#f2f2f7] dark:bg-[#2c2c2e] outline-none text-[#1d1d1f] dark:text-[#f5f5f7] placeholder:text-[#8e8e93] tabular-nums"
                    />
                    <button
                      type="button"
                      onClick={lookupCui}
                      disabled={cuiLookupLoading || !settings.cui}
                      title="Caută date firmă după CUI (ANAF)"
                      className="apple-btn-prominent inline-flex items-center gap-1.5 px-3.5 h-9 disabled:opacity-50 text-[12px] font-semibold shrink-0 cursor-pointer"
                    >
                      {cuiLookupLoading ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Search className="w-3.5 h-3.5" />
                      )}
                      Auto-fill
                    </button>
                  </div>
                  {cuiLookupError && (
                    <div className="flex items-center gap-1 mt-1 text-[11px] text-rose-500">
                      <AlertCircle className="w-3 h-3 shrink-0" />
                      {cuiLookupError}
                    </div>
                  )}
                </div>
                <SettingField
                  label="Reg. Com."
                  value={settings.regCom}
                  onChange={v => update("regCom", v)}
                  placeholder="J40/1234/2020"
                  mono
                />
                <SettingField
                  label="Email"
                  value={settings.email}
                  onChange={v => update("email", v)}
                  placeholder="office@firma.ro"
                  autocomplete="email"
                />
                <SettingField
                  label="Telefon"
                  value={settings.phone}
                  onChange={v => update("phone", v)}
                  placeholder="+40 21 123 4567"
                  autocomplete="tel"
                />
                <div className="md:col-span-2">
                  <SettingField
                    label="Adresă"
                    value={settings.address}
                    onChange={v => update("address", v)}
                    placeholder="Str. Exemplu nr. 1"
                  />
                </div>
                <SettingField
                  label="Oraș"
                  value={settings.city}
                  onChange={v => update("city", v)}
                  placeholder="București"
                />
                <div>
                  <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
                    Țară
                  </label>
                  <select
                    value={settings.country}
                    onChange={e => update("country", e.target.value as Country)}
                    className="w-full h-9 px-3 text-[13px] rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none cursor-pointer"
                  >
                    {countries.map(c => (
                      <option key={c.code} value={c.code}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <BankAccountsSection
                subtitle="Adaugă conturile bancare ale firmei în RON, EUR, USD etc."
                accounts={bankAccounts}
                onAdd={() => addBankAccountFor(setBankAccounts, "EUR")}
                onUpdate={(idx, field, val) => updateBankAccountFor(setBankAccounts, idx, field, val)}
                onRemove={(idx) => removeBankAccountFor(setBankAccounts, idx)}
              />

              {/* Logo firmă */}
              <div className="pt-4 border-t border-black/[0.05] dark:border-white/[0.07] space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                    Logo firmă
                  </h3>
                  {logoBase64 && (
                    <span className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                      PNG, JPG sau SVG (Max 2MB)
                    </span>
                  )}
                </div>

                <div className="flex items-start gap-4">
                  {logoBase64 ? (
                    <div
                      className={`relative inline-flex items-center justify-center p-2 rounded-xl transition-all shadow-xs ${
                        logoHasBackground
                          ? "border border-black/10"
                          : "bg-[#f2f2f7] dark:bg-[#2c2c2e] border border-dashed border-black/[0.12] dark:border-white/[0.14]"
                      }`}
                      style={{
                        backgroundColor: logoHasBackground ? logoBgColor : undefined,
                      }}
                    >
                      <img
                        src={logoBase64}
                        alt="Logo"
                        className="h-9 w-auto max-w-[130px] object-contain"
                      />
                      <button
                        type="button"
                        onClick={() => setLogoBase64("")}
                        className="absolute -top-2.5 -right-2.5 w-7 h-7 rounded-full bg-red-500 text-white flex items-center justify-center hover:bg-red-600 shadow transition-colors cursor-pointer"
                        title="Șterge logo"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ) : (
                    <div className="h-12 w-28 rounded-xl border-2 border-dashed border-black/[0.12] dark:border-white/[0.14] flex flex-col items-center justify-center text-[#8e8e93] text-[11px] gap-0.5">
                      <ImageIcon className="w-4 h-4 opacity-40" />
                      <span>Niciun logo</span>
                    </div>
                  )}

                  <div className="space-y-1.5">
                    <input
                      ref={logoInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/svg+xml"
                      className="hidden"
                      onChange={e => {
                        const file = e.target.files?.[0];
                        if (!file) return;
                        if (file.size > 2 * 1024 * 1024) {
                          toast.error("Logo prea mare. Dimensiunea maximă este 2MB.");
                          return;
                        }
                        const reader = new FileReader();
                        reader.onload = ev =>
                          setLogoBase64(ev.target?.result as string);
                        reader.readAsDataURL(file);
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => logoInputRef.current?.click()}
                      className="apple-btn-glass inline-flex items-center gap-1.5 px-3.5 h-8 text-[#1d1d1f] dark:text-[#f5f5f7] text-[12.5px] font-medium cursor-pointer"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      {logoBase64 ? "Schimbă logo" : "Încarcă logo"}
                    </button>
                    <p className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                      Recomandat PNG transparent.
                    </p>
                  </div>
                </div>

                {/* Toggle Fundal Logo & Color Picker */}
                {logoBase64 && (
                  <div className="mt-3 pt-3 border-t border-black/[0.05] dark:border-white/[0.07] space-y-3">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                          Fundal pentru logo (pe Facturi și PDF-uri)
                        </div>
                        <div className="text-[12px] text-[#6e6e73] dark:text-[#98989d]">
                          {logoHasBackground
                            ? "Logo-ul va fi afișat într-un card cu fundalul selectat mai jos."
                            : "Logo-ul va fi afișat fără fundal (transparent, direct pe albul paginii)."}
                        </div>
                      </div>
                      <label className="relative inline-flex items-center cursor-pointer shrink-0">
                        <input
                          type="checkbox"
                          checked={logoHasBackground}
                          onChange={e => setLogoHasBackground(e.target.checked)}
                          className="sr-only peer"
                        />
                        <div className="w-10 h-5 bg-black/[0.12] peer-focus:outline-none rounded-full peer dark:bg-white/[0.16] peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-[#0071e3]"></div>
                      </label>
                    </div>

                    {/* Color picker când toggle-ul este activ */}
                    {logoHasBackground && (
                      <div className="p-3.5 bg-[#f2f2f7] dark:bg-[#2c2c2e] rounded-xl border border-black/[0.05] dark:border-white/[0.07] space-y-2.5">
                        <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block">
                          Culoare fundal logo
                        </label>
                        <div className="flex flex-wrap items-center gap-2">
                          <div className="flex items-center gap-2 bg-white dark:bg-[#1c1c1e] px-2.5 py-1 rounded-xl border border-black/[0.06] dark:border-white/[0.08]">
                            <input
                              type="color"
                              value={logoBgColor}
                              onChange={e => setLogoBgColor(e.target.value)}
                              className="w-6 h-6 rounded cursor-pointer border-0 bg-transparent p-0"
                            />
                            <input
                              type="text"
                              value={logoBgColor}
                              onChange={e => setLogoBgColor(e.target.value)}
                              placeholder="#0f172a"
                              className="w-20 text-xs tabular-nums uppercase bg-transparent outline-none text-[#1d1d1f] dark:text-[#f5f5f7]"
                            />
                          </div>

                          <div className="flex items-center gap-1.5 ml-1 flex-wrap">
                            <span className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] font-medium mr-1">
                              Paletă rapidă:
                            </span>
                            {[
                              { label: "Graphite", color: "#1c1c1e" },
                              { label: "Negru", color: "#000000" },
                              { label: "Navy", color: "#1e3a5f" },
                              { label: "Smarald", color: "#065f46" },
                              { label: "Indigo", color: "#3730a3" },
                              { label: "Alb", color: "#ffffff" },
                            ].map(c => (
                              <button
                                key={c.color}
                                type="button"
                                onClick={() => setLogoBgColor(c.color)}
                                title={`${c.label} (${c.color})`}
                                className={`w-7 h-7 rounded-full border transition-all cursor-pointer ${
                                  logoBgColor.toLowerCase() === c.color.toLowerCase()
                                    ? "ring-2 ring-[#0071e3] scale-110 border-white"
                                    : "border-black/[0.15] dark:border-white/[0.20] hover:scale-105"
                                }`}
                                style={{ backgroundColor: c.color }}
                              />
                            ))}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Persoană Fizică tab */}
          {activeTab === "pf" && (
            <div className="apple-surface p-5 sm:p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-[15px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                    Date persoană fizică
                  </h2>
                  <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                    Profil separat pe CNP cu mesaje SPV și facturi complet izolate de firmă.
                  </p>
                </div>
                {entityPair?.pf && (
                  entityPair.activeType !== "pf" ? (
                    <button
                      type="button"
                      disabled={switchTenantMutation.isPending}
                      onClick={() => {
                        switchingToTypeRef.current = "pf";
                        switchTenantMutation.mutate({ tenantId: Number(entityPair.pf!.id) });
                      }}
                      className="apple-btn-glass px-3 h-8 text-[12px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <User className="w-3.5 h-3.5" />
                      <span>Comută pe Persoană Fizică</span>
                    </button>
                  ) : (
                    <div className="flex items-center gap-2">
                      <span className="px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/10 text-emerald-700 dark:bg-emerald-500/18 dark:text-emerald-300">
                        Profil activ acum
                      </span>
                      {entityPair.pj && (
                        <button
                          type="button"
                          disabled={switchTenantMutation.isPending}
                          onClick={() => {
                            switchingToTypeRef.current = "pj";
                            switchTenantMutation.mutate({ tenantId: Number(entityPair.pj!.id) });
                          }}
                          className="apple-btn-glass px-3 h-8 text-[12px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <Building2 className="w-3.5 h-3.5" />
                          <span>Comută pe Firmă</span>
                        </button>
                      )}
                    </div>
                  )
                )}
              </div>

              <div className="space-y-3">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <SettingField
                    label="Nume"
                    value={pfLastName}
                    onChange={setPfLastName}
                    placeholder="Popescu"
                    autocomplete="family-name"
                  />
                  <SettingField
                    label="Prenume"
                    value={pfFirstName}
                    onChange={setPfFirstName}
                    placeholder="Ion"
                    autocomplete="given-name"
                  />
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div>
                    <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
                      CNP (13 cifre)
                    </label>
                    <input
                      value={pfCnp}
                      inputMode="numeric"
                      maxLength={13}
                      onChange={e =>
                        setPfCnp(e.target.value.replace(/\D/g, "").slice(0, 13))
                      }
                      placeholder="1850101123456"
                      autoComplete="off"
                      className="w-full px-3 h-9 text-[13px] rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-[#f2f2f7] dark:bg-[#2c2c2e] outline-none text-[#1d1d1f] dark:text-[#f5f5f7] placeholder:text-[#8e8e93] tabular-nums"
                    />
                  </div>
                  <SettingField
                    label="Email"
                    value={pfEmail}
                    onChange={setPfEmail}
                    placeholder="nume@exemplu.ro"
                    autocomplete="email"
                  />
                  <SettingField
                    label="Telefon"
                    value={pfPhone}
                    onChange={setPfPhone}
                    placeholder="+40 722 000 000"
                    autocomplete="tel"
                  />
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div className="md:col-span-2">
                    <SettingField
                      label="Adresă domiciliu"
                      value={pfAddress}
                      onChange={setPfAddress}
                      placeholder="Str. Exemplu nr. 1"
                    />
                  </div>
                  <SettingField
                    label="Oraș"
                    value={pfCity}
                    onChange={setPfCity}
                    placeholder="București"
                  />
                  <div>
                    <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
                      Țară
                    </label>
                    <select
                      value={pfCountry}
                      onChange={e => setPfCountry(e.target.value as Country)}
                      className="w-full h-9 px-3 text-[13px] rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none cursor-pointer"
                    >
                      {countries.map(c => (
                        <option key={c.code} value={c.code}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>

              <BankAccountsSection
                subtitle="Adaugă conturile bancare personale în RON, EUR, USD etc."
                accounts={pfBankAccounts}
                onAdd={() => addBankAccountFor(setPfBankAccounts, "EUR")}
                onUpdate={(idx, field, val) =>
                  updateBankAccountFor(setPfBankAccounts, idx, field, val)
                }
                onRemove={idx => removeBankAccountFor(setPfBankAccounts, idx)}
              />
            </div>
          )}

          {/* Appearance tab */}
          {activeTab === "appearance" && (
            <div className="space-y-4">
              {/* Tema culori */}
              <div className="apple-surface p-5 sm:p-6 space-y-4">
                <div>
                  <h2 className="text-[15px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                    Culoare temă & accent factură
                  </h2>
                  <p className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                    Această culoare este folosită pentru butoane, elemente active și caseta <strong>TOTAL DE PLATĂ</strong> din facturi și PDF.
                  </p>
                </div>

                {/* Paletă teme */}
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center gap-2.5">
                    {THEMES.map(t => (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => saveAppearance(t.id, t.color, activeTemplate)}
                        title={`${t.label} (${t.color})`}
                        style={{ background: t.color }}
                        className={`w-9 h-9 rounded-xl flex items-center justify-center transition-all shadow-xs cursor-pointer ${
                          !isCustomColor && activeTheme === t.id
                            ? "ring-2 ring-offset-2 ring-[#0071e3] scale-105"
                            : "opacity-85 hover:opacity-100 hover:scale-105"
                        }`}
                      >
                        {!isCustomColor && activeTheme === t.id && (
                          <Check className="w-4 h-4 text-white" />
                        )}
                      </button>
                    ))}

                    {/* Selector de culoare (Color Picker) */}
                    <div className="relative" title="Apasă pentru a alege orice culoare dorită din paletă">
                      <div
                        className={`relative w-9 h-9 rounded-xl flex items-center justify-center transition-all shadow-xs cursor-pointer overflow-hidden ${
                          isCustomColor
                            ? "ring-2 ring-offset-2 ring-[#0071e3] scale-105"
                            : "opacity-85 hover:opacity-100 hover:scale-105"
                        }`}
                        style={{
                          background: isCustomColor
                            ? themeColor
                            : "conic-gradient(from 180deg at 50% 50%, #f43f5e 0deg, #ec4899 45deg, #a855f7 90deg, #6366f1 135deg, #3b82f6 180deg, #14b8a6 225deg, #22c55e 270deg, #eab308 315deg, #f43f5e 360deg)",
                        }}
                      >
                        {isCustomColor ? (
                          <Check className="w-4 h-4 text-white drop-shadow" />
                        ) : (
                          <Palette className="w-4 h-4 text-white drop-shadow" />
                        )}
                        <input
                          type="color"
                          value={themeColor}
                          onChange={e => saveAppearance("custom", e.target.value, activeTemplate)}
                          className="absolute inset-0 opacity-0 cursor-pointer w-full h-full"
                          title="Alege orice culoare dorită"
                        />
                      </div>
                    </div>

                    {/* Etichetă & input HEX */}
                    <div className="flex items-center gap-2 ml-1 bg-[#f2f2f7] dark:bg-[#2c2c2e] px-3 py-1.5 rounded-xl border border-black/[0.06] dark:border-white/[0.08]">
                      <span className="text-[12.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                        {isCustomColor ? "Personalizată:" : `${THEMES.find(t => t.id === activeTheme)?.label || "Verde"}:`}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <span className="w-3 h-3 rounded-full shadow-inner border border-black/10" style={{ backgroundColor: themeColor }} />
                        <input
                          type="text"
                          value={themeColor}
                          onChange={e => saveAppearance("custom", e.target.value, activeTemplate)}
                          placeholder="#16A34A"
                          className="w-20 text-[12.5px] tabular-nums uppercase bg-transparent outline-none text-[#1d1d1f] dark:text-[#f5f5f7] font-semibold"
                        />
                      </div>
                    </div>
                  </div>
                </div>

                {/* Previzualizare card Total de plată */}
                <div className="pt-3 border-t border-black/[0.05] dark:border-white/[0.07]">
                  <span className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-2">
                    Previzualizare total factură
                  </span>
                  <div className="max-w-xs bg-[#f2f2f7] dark:bg-[#2c2c2e] p-3.5 rounded-2xl border border-black/[0.05] dark:border-white/[0.07] space-y-1.5">
                    <div className="flex justify-between text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
                      <span>Total fără TVA:</span>
                      <span className="font-semibold tabular-nums text-[#1d1d1f] dark:text-[#f5f5f7]">733.44 RON</span>
                    </div>
                    <div className="flex justify-between text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
                      <span>Total TVA:</span>
                      <span className="font-semibold tabular-nums text-[#1d1d1f] dark:text-[#f5f5f7]">154.02 RON</span>
                    </div>
                    <div
                      className="flex justify-between py-2 px-3 text-[13.5px] font-bold text-white rounded-xl shadow-xs transition-colors"
                      style={{ backgroundColor: themeColor }}
                    >
                      <span>TOTAL DE PLATĂ:</span>
                      <span className="tabular-nums">887.46 RON</span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Sablon factura */}
              <div className="apple-surface p-5 sm:p-6">
                <h2 className="text-[15px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] mb-3">
                  Model factură PDF
                </h2>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  {INVOICE_TEMPLATES.map(tmpl => (
                    <button
                      key={tmpl.id}
                      type="button"
                      onClick={() => saveAppearance(activeTheme, themeColor, tmpl.id)}
                      className={`apple-card-btn p-3.5 rounded-2xl border text-left transition-all cursor-pointer ${
                        activeTemplate === tmpl.id
                          ? "border-[#0071e3] bg-[#0071e3]/[0.05] dark:bg-[#0a84ff]/[0.10]"
                          : "border-black/[0.08] dark:border-white/[0.10] bg-[#f2f2f7]/60 dark:bg-[#2c2c2e]/60 hover:border-black/[0.16] dark:hover:border-white/[0.20]"
                      }`}
                    >
                      <div
                        className={`w-full h-10 rounded-xl mb-2.5 flex items-center justify-center ${
                          tmpl.id === "classic"
                            ? "bg-[#1d1d1f]"
                            : tmpl.id === "modern"
                              ? "bg-gradient-to-br from-[#1d1d1f] to-[#0071e3]"
                              : "bg-white border border-black/[0.08]"
                        }`}
                      >
                        <FileText
                          className={`w-5 h-5 ${
                            tmpl.id === "minimal"
                              ? "text-[#8e8e93]"
                              : "text-white"
                          }`}
                        />
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                          {tmpl.label}
                        </span>
                        {activeTemplate === tmpl.id && (
                          <Check className="w-3.5 h-3.5 text-[#0071e3] dark:text-[#0a84ff]" />
                        )}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Invoicing tab */}
          {activeTab === "invoicing" && (
            <div className="apple-surface p-5 sm:p-6 space-y-5">
              <h2 className="text-[15px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Setări facturare
              </h2>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <SettingField
                  label="Prefix re-factură"
                  value={settings.invoicePrefix}
                  onChange={v => update("invoicePrefix", v)}
                  placeholder="RF"
                  mono
                />
                <div>
                  <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
                    Număr start
                  </label>
                  <input
                    type="number"
                    value={settings.invoiceStartNumber}
                    onChange={e =>
                      update("invoiceStartNumber", +e.target.value)
                    }
                    className="w-full px-3.5 h-9 text-[13px] tabular-nums rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-[#f2f2f7] dark:bg-[#2c2c2e] outline-none text-[#1d1d1f] dark:text-[#f5f5f7]"
                  />
                </div>
                <div>
                  <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
                    Zile scadență implicite
                  </label>
                  <input
                    type="number"
                    value={settings.defaultDueDays}
                    onChange={e => update("defaultDueDays", +e.target.value)}
                    className="w-full px-3.5 h-9 text-[13px] tabular-nums rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-[#f2f2f7] dark:bg-[#2c2c2e] outline-none text-[#1d1d1f] dark:text-[#f5f5f7]"
                  />
                </div>
                <div>
                  <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
                    Adaos implicit (%)
                  </label>
                  <input
                    type="number"
                    value={settings.defaultMarkupPercent}
                    onChange={e =>
                      update("defaultMarkupPercent", +e.target.value)
                    }
                    className="w-full px-3.5 h-9 text-[13px] tabular-nums rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-[#f2f2f7] dark:bg-[#2c2c2e] outline-none text-[#1d1d1f] dark:text-[#f5f5f7]"
                  />
                </div>
                <div>
                  <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
                    Cotă TVA implicită (%)
                  </label>
                  <select
                    value={settings.defaultVatRate}
                    onChange={e => update("defaultVatRate", +e.target.value)}
                    className="w-full h-9 px-3.5 text-[13px] rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none cursor-pointer"
                  >
                    <option value={21}>21% — Standard</option>
                    <option value={11}>11% — Redusă (din 01.08.2025)</option>
                    <option value={19}>19% — Veche (până în 31.07.2025)</option>
                    <option value={9}>9% — Veche redusă</option>
                    <option value={5}>5% — Veche super-redusă</option>
                    <option value={0}>0% — Scutit</option>
                  </select>
                </div>
              </div>

              <div className="pt-4 border-t border-black/[0.05] dark:border-white/[0.07]">
                <div className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-2">
                  Previzualizare numerotare
                </div>
                <div className="flex items-center gap-2 p-3.5 bg-[#f2f2f7] dark:bg-[#2c2c2e] rounded-xl">
                  <span className="text-[14px] font-semibold tabular-nums text-[#1d1d1f] dark:text-[#f5f5f7]">
                    {settings.invoicePrefix}-2024-
                    {String(settings.invoiceStartNumber).padStart(4, "0")}
                  </span>
                  <span className="text-[12px] text-[#6e6e73] dark:text-[#98989d]">
                    → prima re-factură
                  </span>
                </div>
              </div>
            </div>
          )}

          {/* Localization tab */}
          {activeTab === "localization" && (
            <div className="apple-surface p-5 sm:p-6 space-y-5">
              <h2 className="text-[15px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Localizare & multi-currency
              </h2>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
                    Monedă implicită
                  </label>
                  <select
                    value={settings.defaultCurrency}
                    onChange={e =>
                      update("defaultCurrency", e.target.value as Currency)
                    }
                    className="w-full h-9 px-3.5 text-[13px] rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none cursor-pointer"
                  >
                    {currencies.map(c => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
                    Limbă implicită facturi
                  </label>
                  <select
                    value={settings.defaultLanguage}
                    onChange={e =>
                      update("defaultLanguage", e.target.value as Language)
                    }
                    className="w-full h-9 px-3.5 text-[13px] rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none cursor-pointer"
                  >
                    {languages.map(l => (
                      <option key={l.code} value={l.code}>
                        {l.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="pt-4 border-t border-black/[0.05] dark:border-white/[0.07]">
                <div className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-2.5">
                  Monede suportate
                </div>
                <div className="flex flex-wrap gap-2">
                  {currencies.map(c => (
                    <div
                      key={c}
                      style={
                        c === settings.defaultCurrency
                          ? { backgroundColor: "var(--tenant-theme-color, #0071e3)" }
                          : undefined
                      }
                      className={`px-3 py-1.5 rounded-full text-[12px] font-semibold ${
                        c === settings.defaultCurrency
                          ? "text-white"
                          : "bg-[#f2f2f7] text-[#3a3a3c] dark:bg-[#2c2c2e] dark:text-[#ebebf5]"
                      }`}
                    >
                      {c}
                    </div>
                  ))}
                </div>
              </div>

              <div className="pt-4 border-t border-black/[0.05] dark:border-white/[0.07]">
                <div className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-2.5">
                  Țări suportate
                </div>
                <div className="flex flex-wrap gap-2">
                  {countries.map(c => (
                    <div
                      key={c.code}
                      className="px-3 py-1.5 rounded-full text-[12px] font-medium bg-[#f2f2f7] text-[#3a3a3c] dark:bg-[#2c2c2e] dark:text-[#ebebf5]"
                    >
                      {c.flag} {c.label}
                    </div>
                  ))}
                </div>
                <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-2">
                  Mai multe țări vor fi adăugate în versiunile viitoare.
                </p>
              </div>

              <div className="pt-4 border-t border-black/[0.05] dark:border-white/[0.07]">
                <div className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-2.5">
                  Limbi facturi
                </div>
                <div className="flex flex-wrap gap-2">
                  {languages.map(l => (
                    <div
                      key={l.code}
                      style={
                        l.code === settings.defaultLanguage
                          ? { backgroundColor: "var(--tenant-theme-color, #0071e3)" }
                          : undefined
                      }
                      className={`px-3 py-1.5 rounded-full text-[12px] font-semibold ${
                        l.code === settings.defaultLanguage
                          ? "text-white"
                          : "bg-[#f2f2f7] text-[#3a3a3c] dark:bg-[#2c2c2e] dark:text-[#ebebf5]"
                      }`}
                    >
                      {l.label}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Notifications tab */}
          {activeTab === "notifications" && (
            <div className="apple-surface p-5 sm:p-6 space-y-5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <h2 className="text-[15px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                  Notificări & Memento-uri Scadență
                </h2>
                {isLoadingOwnerOverdue && (
                  <span className="inline-flex items-center gap-1.5 text-[12px] text-[#6e6e73] dark:text-[#98989d]">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Se încarcă...</span>
                  </span>
                )}
              </div>

              {/* Card 1: Notificare pe Email către Tine (Proprietar / Firmă) + Clopoțel */}
              {(() => {
                const cfg = ownerOverdueData?.config;
                const stats = ownerOverdueData?.stats;
                const emailEnabled = Boolean(cfg?.emailEnabled);
                const bellEnabled = cfg?.bellEnabled ?? true;
                const includeEmitted = cfg?.includeEmitted ?? true;
                const includeSuppliers = cfg?.includeReceivedSuppliers ?? true;
                const isDailyMode = Boolean(cfg?.sendDailyDigestWhenOverdue);

                return (
                  <div className="border border-black/[0.06] dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 bg-[#f2f2f7]/65 dark:bg-[#2c2c2e]/60 space-y-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-start gap-3 min-w-0">
                        <div className="w-9 h-9 rounded-xl bg-white dark:bg-[#3a3a3c] flex items-center justify-center text-[#0071e3] dark:text-[#0a84ff] shrink-0 shadow-2xs">
                          <Mail className="w-4 h-4" />
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <h3 className="text-[14px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                              Notificare pe email către tine — Facturi neachitate după scadență
                            </h3>
                            <span
                              className={cn(
                                "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium font-sans tabular-nums",
                                emailEnabled
                                  ? "bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                                  : "bg-black/[0.06] text-[#6e6e73] dark:bg-white/[0.10] dark:text-[#98989d]"
                              )}
                            >
                              {emailEnabled ? "Activ · Zilnic 09:00" : "Inactiv"}
                            </span>
                          </div>
                          <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-1 leading-relaxed">
                            Primești automat pe email lista facturilor care au depășit termenul de scadență și nu figurează încasate sau plătite în extrasele bancare PSD2.
                          </p>
                        </div>
                      </div>

                      <button
                        type="button"
                        role="switch"
                        data-testid="owner-overdue-email-toggle"
                        aria-checked={emailEnabled}
                        aria-label="Activează notificarea pe email la facturi neachitate după scadență"
                        disabled={saveOwnerOverdueMut.isPending}
                        onClick={() =>
                          void handlePatchOwnerOverdue(
                            { emailEnabled: !emailEnabled },
                            !emailEnabled
                              ? "Notificarea pe email pentru facturi restante a fost activată."
                              : "Notificarea automată pe email a fost oprită."
                          )
                        }
                        className={cn(
                          "relative inline-flex h-[28px] w-[48px] shrink-0 rounded-full p-0.5 transition-colors duration-200 cursor-pointer touch-manipulation disabled:opacity-50",
                          emailEnabled
                            ? "bg-[#34c759]"
                            : "bg-black/[0.16] dark:bg-white/[0.18]"
                        )}
                      >
                        <span
                          className={cn(
                            "inline-block h-6 w-6 rounded-full bg-white shadow-sm transform transition-transform duration-200",
                            emailEnabled ? "translate-x-[20px]" : "translate-x-0"
                          )}
                        />
                      </button>
                    </div>

                    {/* Live Status Strip */}
                    {stats && (
                      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#1c1c1e] border border-black/[0.05] dark:border-white/[0.07] font-sans tabular-nums text-[12px]">
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0">
                          <span className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                            Situație live azi:
                          </span>
                          <span
                            className={cn(
                              "font-semibold",
                              stats.overdueEmittedCount > 0
                                ? "text-rose-600 dark:text-rose-400"
                                : "text-emerald-600 dark:text-emerald-400"
                            )}
                          >
                            {stats.overdueEmittedCount} emise restante
                          </span>
                          <span className="text-[#8e8e93]">·</span>
                          <span
                            className={cn(
                              "font-semibold",
                              stats.overdueSuppliersCount > 0
                                ? "text-amber-600 dark:text-amber-400"
                                : "text-[#6e6e73] dark:text-[#98989d]"
                            )}
                          >
                            {stats.overdueSuppliersCount} furnizori scadente
                          </span>
                          <span className="text-[#8e8e93]">·</span>
                          <span className="text-[#6e6e73] dark:text-[#98989d]">
                            {stats.dueSoonCount} scadențe apropiate
                          </span>
                        </div>

                        <button
                          type="button"
                          onClick={() =>
                            setLocation("/pnl-si-creante?tab=receivables")
                          }
                          className="text-[12px] font-semibold text-[#0071e3] dark:text-[#64d2ff] hover:underline inline-flex items-center gap-1 cursor-pointer shrink-0"
                        >
                          <span>Vezi creanțe</span>
                          <ExternalLink className="w-3 h-3" />
                        </button>
                      </div>
                    )}

                    {/* Email & Threshold Inputs */}
                    <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
                      <div className="sm:col-span-5 min-w-0">
                        <label
                          htmlFor="owner-overdue-email-input"
                          className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1"
                        >
                          Adresa de email unde primești alerta
                        </label>
                        <input
                          id="owner-overdue-email-input"
                          type="email"
                          value={ownerNotifEmail}
                          onChange={(e) => setOwnerNotifEmail(e.target.value)}
                          placeholder="email@companie.ro"
                          className="w-full px-3 h-9 text-[16px] sm:text-[13.5px] rounded-xl border border-black/[0.07] dark:border-white/[0.10] bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] placeholder:text-[#8e8e93] outline-none"
                        />
                      </div>

                      <div className="sm:col-span-3 min-w-0">
                        <label
                          htmlFor="owner-before-days-input"
                          className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1"
                        >
                          Înainte de scadență (zile)
                        </label>
                        <input
                          id="owner-before-days-input"
                          type="number"
                          min={0}
                          max={60}
                          value={ownerBeforeDays}
                          onChange={(e) => setOwnerBeforeDays(e.target.value)}
                          className="w-full px-3 h-9 text-[16px] sm:text-[13.5px] font-sans tabular-nums rounded-xl border border-black/[0.07] dark:border-white/[0.10] bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none"
                        />
                      </div>

                      <div className="sm:col-span-4 min-w-0">
                        <label
                          htmlFor="owner-overdue-csv-input"
                          className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1"
                        >
                          După scadență (+zile întârziere)
                        </label>
                        <input
                          id="owner-overdue-csv-input"
                          type="text"
                          disabled={isDailyMode}
                          value={ownerOverdueCsv}
                          onChange={(e) => setOwnerOverdueCsv(e.target.value)}
                          placeholder="1,3,7,15,30"
                          className="w-full px-3 h-9 text-[16px] sm:text-[13.5px] font-sans tabular-nums rounded-xl border border-black/[0.07] dark:border-white/[0.10] bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] disabled:opacity-50 outline-none"
                        />
                      </div>
                    </div>

                    {/* Frequency Mode & Scope Toggles */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div className="p-3 rounded-xl bg-white dark:bg-[#1c1c1e] border border-black/[0.05] dark:border-white/[0.07] space-y-2 min-w-0">
                        <div className="text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d]">
                          Frecvență email după depășirea scadenței
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {(
                            [
                              {
                                daily: false,
                                label: "La praguri (+1, 3, 7, 15, 30 zile)",
                              },
                              {
                                daily: true,
                                label: "Zilnic la 09:00 până la încasare",
                              },
                            ] as const
                          ).map((opt) => (
                            <button
                              key={String(opt.daily)}
                              type="button"
                              disabled={saveOwnerOverdueMut.isPending}
                              onClick={() =>
                                void handlePatchOwnerOverdue(
                                  { sendDailyDigestWhenOverdue: opt.daily },
                                  "Frecvența notificărilor pe email a fost actualizată."
                                )
                              }
                              className={cn(
                                "px-2.5 h-7 rounded-full text-[11.5px] font-semibold transition-all cursor-pointer touch-manipulation",
                                isDailyMode === opt.daily
                                  ? "bg-[#0071e3] text-white shadow-2xs"
                                  : "bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#3a3a3c] dark:text-[#d1d1d6] hover:bg-black/[0.08] dark:hover:bg-white/[0.12]"
                              )}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="p-3 rounded-xl bg-white dark:bg-[#1c1c1e] border border-black/[0.05] dark:border-white/[0.07] space-y-2 min-w-0">
                        <div className="text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d]">
                          Documente incluse în verificare
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              void handlePatchOwnerOverdue(
                                { includeEmitted: !includeEmitted },
                                "Filtrul pentru facturi emise a fost actualizat."
                              )
                            }
                            className={cn(
                              "px-2.5 h-7 rounded-full text-[11.5px] font-semibold transition-all cursor-pointer touch-manipulation",
                              includeEmitted
                                ? "bg-[#0071e3] text-white shadow-2xs"
                                : "bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#3a3a3c] dark:text-[#d1d1d6]"
                            )}
                          >
                            Facturi emise (clienți)
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void handlePatchOwnerOverdue(
                                { includeReceivedSuppliers: !includeSuppliers },
                                "Filtrul pentru facturi furnizori a fost actualizat."
                              )
                            }
                            className={cn(
                              "px-2.5 h-7 rounded-full text-[11.5px] font-semibold transition-all cursor-pointer touch-manipulation",
                              includeSuppliers
                                ? "bg-[#0071e3] text-white shadow-2xs"
                                : "bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#3a3a3c] dark:text-[#d1d1d6]"
                            )}
                          >
                            Facturi furnizori
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void handlePatchOwnerOverdue(
                                { bellEnabled: !bellEnabled },
                                !bellEnabled
                                  ? "Alerta în clopoțel a fost activată."
                                  : "Alerta în clopoțel a fost oprită."
                              )
                            }
                            className={cn(
                              "px-2.5 h-7 rounded-full text-[11.5px] font-semibold transition-all cursor-pointer touch-manipulation inline-flex items-center gap-1",
                              bellEnabled
                                ? "bg-[#0071e3] text-white shadow-2xs"
                                : "bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#3a3a3c] dark:text-[#d1d1d6]"
                            )}
                          >
                            <Bell className="w-3 h-3" />
                            <span>Clopoțel în app</span>
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* Action Buttons */}
                    <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1">
                      <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums">
                        {cfg?.lastEmailSentAt
                          ? `Ultimul email trimis: ${formatRoTimestamp(cfg.lastEmailSentAt)}`
                          : "Niciun email automat trimis încă"}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          data-testid="send-owner-overdue-now-btn"
                          disabled={sendOwnerOverdueNowMut.isPending}
                          onClick={() => void handleSendOwnerDigestNow()}
                          className="h-9 px-3.5 rounded-full bg-white dark:bg-[#1c1c1e] hover:bg-black/[0.04] dark:hover:bg-white/[0.08] border border-black/[0.08] dark:border-white/[0.12] text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center gap-1.5 transition-colors cursor-pointer touch-manipulation disabled:opacity-60"
                        >
                          {sendOwnerOverdueNowMut.isPending ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Send className="w-3.5 h-3.5 text-[#0071e3] dark:text-[#64d2ff]" />
                          )}
                          <span>Trimite acum sumarul pe email</span>
                        </button>

                        <button
                          type="button"
                          data-testid="save-owner-overdue-btn"
                          disabled={saveOwnerOverdueMut.isPending}
                          onClick={() =>
                            void handlePatchOwnerOverdue(
                              {
                                emailEnabled: cfg?.configured
                                  ? emailEnabled
                                  : true,
                              },
                              "Setările de notificare pe email la scadență au fost salvate și activate."
                            )
                          }
                          className="apple-btn-prominent h-9 px-4 text-[12.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer touch-manipulation disabled:opacity-60"
                        >
                          {saveOwnerOverdueMut.isPending ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Check className="w-3.5 h-3.5" />
                          )}
                          <span>Salvează setările</span>
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })()}

              {/* Card 2: Memento Automat pe Email direct către Client (cu PDF atașat) */}
              <div className="border border-black/[0.06] dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 bg-[#f2f2f7]/65 dark:bg-[#2c2c2e]/60 space-y-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-3 min-w-0">
                    <div className="w-9 h-9 rounded-xl bg-white dark:bg-[#3a3a3c] flex items-center justify-center text-[#0071e3] dark:text-[#0a84ff] shrink-0 shadow-2xs">
                      <Send className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-[14px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                          Memento automat pe email către client (cu PDF-ul facturii atașat)
                        </h3>
                        <span
                          className={cn(
                            "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium font-sans tabular-nums",
                            clientRemEnabled
                              ? "bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                              : "bg-black/[0.06] text-[#6e6e73] dark:bg-white/[0.10] dark:text-[#98989d]"
                          )}
                        >
                          {clientRemEnabled
                            ? "Activ · Zilnic 09:30"
                            : "Oprit implicit"}
                        </span>
                      </div>
                      <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-1 leading-relaxed">
                        Opțional: trimite direct clientului un memento politicos pe email cu PDF-ul facturii, IBAN-ul firmei și restul de plată la pragurile de zile alese.
                      </p>
                    </div>
                  </div>

                  <button
                    type="button"
                    role="switch"
                    data-testid="client-overdue-email-toggle"
                    aria-checked={clientRemEnabled}
                    aria-label="Activează memento automat pe email către client"
                    disabled={saveClientReminderMut.isPending}
                    onClick={() =>
                      void handleSaveClientReminders(!clientRemEnabled)
                    }
                    className={cn(
                      "relative inline-flex h-[28px] w-[48px] shrink-0 rounded-full p-0.5 transition-colors duration-200 cursor-pointer touch-manipulation disabled:opacity-50",
                      clientRemEnabled
                        ? "bg-[#34c759]"
                        : "bg-black/[0.16] dark:bg-white/[0.18]"
                    )}
                  >
                    <span
                      className={cn(
                        "inline-block h-6 w-6 rounded-full bg-white shadow-sm transform transition-transform duration-200",
                        clientRemEnabled
                          ? "translate-x-[20px]"
                          : "translate-x-0"
                      )}
                    />
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
                  <div className="sm:col-span-4 min-w-0">
                    <label
                      htmlFor="client-rem-before-days"
                      className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1"
                    >
                      Zile înainte de scadență
                    </label>
                    <input
                      id="client-rem-before-days"
                      type="number"
                      min={0}
                      max={60}
                      value={clientRemBeforeDays}
                      onChange={(e) => setClientRemBeforeDays(e.target.value)}
                      className="w-full px-3 h-9 text-[16px] sm:text-[13.5px] font-sans tabular-nums rounded-xl border border-black/[0.07] dark:border-white/[0.10] bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none"
                    />
                  </div>

                  <div className="sm:col-span-4 min-w-0">
                    <label
                      htmlFor="client-rem-overdue-csv"
                      className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1"
                    >
                      Zile după scadență (+zile)
                    </label>
                    <input
                      id="client-rem-overdue-csv"
                      type="text"
                      value={clientRemOverdueCsv}
                      onChange={(e) => setClientRemOverdueCsv(e.target.value)}
                      placeholder="3,7,15"
                      className="w-full px-3 h-9 text-[16px] sm:text-[13.5px] font-sans tabular-nums rounded-xl border border-black/[0.07] dark:border-white/[0.10] bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none"
                    />
                  </div>

                  <div className="sm:col-span-4 flex items-center justify-between sm:justify-end gap-2.5">
                    <label className="inline-flex items-center gap-2 text-[12px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={clientRemCcAccountant}
                        onChange={(e) =>
                          setClientRemCcAccountant(e.target.checked)
                        }
                        className="w-4 h-4 rounded accent-[#0071e3]"
                      />
                      <span>CC Contabil</span>
                    </label>

                    <button
                      type="button"
                      disabled={saveClientReminderMut.isPending}
                      onClick={() => void handleSaveClientReminders()}
                      className="h-9 px-3.5 rounded-full bg-white dark:bg-[#1c1c1e] hover:bg-black/[0.04] dark:hover:bg-white/[0.08] border border-black/[0.08] dark:border-white/[0.12] text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center gap-1.5 transition-colors cursor-pointer touch-manipulation disabled:opacity-60"
                    >
                      {saveClientReminderMut.isPending ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Check className="w-3.5 h-3.5" />
                      )}
                      <span>Salvează</span>
                    </button>
                  </div>
                </div>
              </div>

              {/* Card 3: Alte alerte de sistem (persistente în baza de date) */}
              <div className="pt-1 space-y-1">
                {[
                  {
                    key: "notifyOnNewSpvImport" as const,
                    label: "Factură nouă importată din SPV ANAF",
                    desc: "Notificare la fiecare sincronizare automată de documente noi",
                    enabled: ownerOverdueData?.config?.notifyOnNewSpvImport ?? true,
                  },
                  {
                    key: "notifyOnInvoicePaid" as const,
                    label: "Factură încasată / reconciliată cu banca",
                    desc: "Notificare când o factură este cuplată cu extrasul PSD2",
                    enabled: ownerOverdueData?.config?.notifyOnInvoicePaid ?? true,
                  },
                  {
                    key: "notifyOnSyncError" as const,
                    label: "Eroare sincronizare ANAF / Bancă",
                    desc: "Alertă când un token expiră sau o integrare eșuează",
                    enabled: ownerOverdueData?.config?.notifyOnSyncError ?? true,
                  },
                ].map((notif) => (
                  <div
                    key={notif.key}
                    className="flex items-center justify-between gap-3 py-3 border-b border-black/[0.05] dark:border-white/[0.07] last:border-0"
                  >
                    <div className="min-w-0">
                      <div className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                        {notif.label}
                      </div>
                      <div className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                        {notif.desc}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={notif.enabled}
                      disabled={saveOwnerOverdueMut.isPending}
                      onClick={() =>
                        void handlePatchOwnerOverdue(
                          { [notif.key]: !notif.enabled },
                          "Preferința de notificare a fost salvată."
                        )
                      }
                      style={
                        notif.enabled
                          ? {
                              backgroundColor:
                                "var(--tenant-theme-color, #0071e3)",
                            }
                          : undefined
                      }
                      className={`relative w-11 h-6 shrink-0 rounded-full transition-colors duration-200 cursor-pointer touch-manipulation disabled:opacity-50 ${
                        notif.enabled
                          ? ""
                          : "bg-black/[0.12] dark:bg-white/[0.16]"
                      }`}
                    >
                      <span
                        className={`absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full shadow-xs transition-transform duration-200 ${
                          notif.enabled ? "translate-x-5" : "translate-x-0"
                        }`}
                      />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Security tab */}
          {activeTab === "security" && (
            <div className="apple-surface p-5 sm:p-6 space-y-4">
              <h2 className="text-[15px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Securitate
              </h2>

              {/* Card Face ID / Touch ID — Apple Passkeys (WebAuthn FIDO2) */}
              <div className="border border-black/[0.05] dark:border-white/[0.07] rounded-2xl p-4 sm:p-5 bg-[#f2f2f7]/60 dark:bg-[#2c2c2e]/60 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                  <div className="flex items-start gap-3 min-w-0">
                    <div className="w-9 h-9 rounded-xl bg-white dark:bg-[#3a3a3c] flex items-center justify-center text-[#0071e3] dark:text-[#0a84ff] shrink-0 shadow-2xs">
                      <BiometricDeviceIcon className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-[14px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                          {biometricInfo.shortLabel} — Apple Passkeys
                        </h3>
                        {(myPasskeys?.length || 0) > 0 ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium font-sans tabular-nums bg-emerald-500/10 text-emerald-700 dark:bg-emerald-500/18 dark:text-emerald-300">
                            <ShieldCheck className="w-3 h-3" />
                            {myPasskeys!.length}{" "}
                            {myPasskeys!.length === 1
                              ? "dispozitiv activ"
                              : "dispozitive active"}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-black/[0.06] text-[#6e6e73] dark:bg-white/[0.10] dark:text-[#98989d]">
                            Neconfigurat
                          </span>
                        )}
                      </div>
                      <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-1 max-w-xl leading-relaxed">
                        Autentificare biometrică dintr-o singură atingere cu{" "}
                        {biometricInfo.shortLabel}, fără introducerea parolei.
                        Cheia criptografică FIDO2 rămâne stocată exclusiv în
                        Secure Enclave / iCloud Keychain pe dispozitivul tău.
                      </p>
                    </div>
                  </div>
                </div>

                {webAuthnSupported ? (
                  <div className="flex flex-col sm:flex-row items-stretch sm:items-end gap-2.5 pt-1">
                    <div className="flex-1 min-w-0">
                      <label
                        htmlFor="passkey-device-name"
                        className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1"
                      >
                        Denumire dispozitiv
                      </label>
                      <input
                        id="passkey-device-name"
                        type="text"
                        maxLength={160}
                        value={passkeyDeviceName}
                        onChange={(e) => setPasskeyDeviceName(e.target.value)}
                        placeholder={biometricInfo.deviceDefaultName}
                        className="w-full px-3 h-9 text-[16px] sm:text-[13.5px] rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] placeholder:text-[#8e8e93] outline-none"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={handleRegisterPasskey}
                      disabled={isRegisteringPasskey}
                      className="apple-btn-prominent px-4 h-9 text-[12.5px] font-semibold inline-flex items-center justify-center gap-2 shrink-0 cursor-pointer disabled:opacity-60 touch-manipulation"
                    >
                      {isRegisteringPasskey ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>Se activează...</span>
                        </>
                      ) : (
                        <>
                          <BiometricDeviceIcon className="w-3.5 h-3.5" />
                          <span>{biometricInfo.buttonActivateLabel}</span>
                        </>
                      )}
                    </button>
                  </div>
                ) : (
                  <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/20 text-[12px] text-amber-800 dark:text-amber-300">
                    Browserul curent nu expune suport WebAuthn Passkeys.
                    Deschide aplicația în Safari sau Chrome pe HTTPS pentru a
                    activa {biometricInfo.shortLabel}.
                  </div>
                )}

                {isLoadingPasskeys ? (
                  <div className="flex items-center gap-2 text-[12px] text-[#6e6e73] dark:text-[#98989d] pt-1">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Se încarcă dispozitivele Passkey...</span>
                  </div>
                ) : myPasskeys && myPasskeys.length > 0 ? (
                  <div className="space-y-2 pt-1">
                    <div className="text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d]">
                      Dispozitive înregistrate pe contul tău
                    </div>
                    {myPasskeys.map((pk) => {
                      const isFaceDevice = /iphone|ipad|face\s*id/i.test(
                        pk.deviceName
                      );
                      const RowIcon = isFaceDevice ? ScanFace : Fingerprint;
                      return (
                        <div
                          key={pk.id}
                          className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#1c1c1e] border border-black/[0.05] dark:border-white/[0.07]"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <div className="w-8 h-8 rounded-lg bg-[#f2f2f7] dark:bg-[#2c2c2e] flex items-center justify-center text-[#0071e3] dark:text-[#64d2ff] shrink-0">
                              <RowIcon className="w-4 h-4" />
                            </div>
                            <div className="min-w-0">
                              <div className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                                {pk.deviceName}
                              </div>
                              <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums truncate">
                                Adăugat la {formatRoTimestamp(pk.createdAt)} ·{" "}
                                {pk.lastUsedAt
                                  ? `Ultima utilizare: ${formatRoTimestamp(pk.lastUsedAt)}`
                                  : "Neutilizat la login încă"}
                              </div>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => setPasskeyToDelete(pk)}
                            title="Revocă acest Passkey"
                            aria-label={`Revocă Passkey ${pk.deviceName}`}
                            className="w-8 h-8 rounded-full inline-flex items-center justify-center text-[#8e8e93] hover:text-rose-600 hover:bg-rose-500/10 dark:hover:text-rose-400 transition-colors shrink-0 cursor-pointer touch-manipulation"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      );
                    })}

                    {/* Biometric App Lock Controls (Phone / PWA & Session Re-lock) */}
                    {(() => {
                      const lockEnabled =
                        biometricLockSettings?.appLockEnabled ?? true;
                      const lockScope: BiometricAppLockScope =
                        biometricLockSettings?.appLockScope ?? "mobile_pwa";
                      const reLockSec =
                        biometricLockSettings?.reLockAfterSeconds ?? 15;
                      const currentAccId = Number(
                        (currentAccount as any)?.accountId ||
                          currentAccount?.id ||
                          0
                      );

                      const handlePatchBioLock = async (patch: {
                        appLockEnabled?: boolean;
                        appLockScope?: BiometricAppLockScope;
                        reLockAfterSeconds?: number;
                      }) => {
                        try {
                          if (currentAccId > 0) {
                            markBiometricSessionUnlocked(currentAccId);
                          }
                          await updateBiometricLockMutation.mutateAsync(patch);
                          await Promise.all([
                            refetchBiometricLockSettings(),
                            utils.auth.me.invalidate(),
                          ]);
                          toast.success(
                            `Preferințele de blocare cu ${biometricInfo.shortLabel} au fost actualizate.`
                          );
                        } catch (err) {
                          toast.error(
                            cleanErrorMessage(
                              err,
                              "Nu s-au putut salva setările biometrice."
                            )
                          );
                        }
                      };

                      return (
                        <div className="mt-3 pt-3 border-t border-black/[0.06] dark:border-white/[0.08] space-y-3">
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                              <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                Solicită{" "}
                                {biometricInfo.kind === "faceId"
                                  ? "Face ID"
                                  : "Face ID / Touch ID"}{" "}
                                la intrarea în aplicație
                              </div>
                              <p className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] mt-0.5 leading-snug">
                                Când este activ, deschiderea aplicației pe
                                telefon sau revenirea din fundal cere confirmare
                                biometrică înainte de afișarea soldurilor și
                                facturilor.
                              </p>
                            </div>
                            <button
                              type="button"
                              role="switch"
                              data-testid="biometric-app-lock-toggle"
                              aria-checked={lockEnabled}
                              aria-label={`Solicită ${biometricInfo.shortLabel} la intrarea în aplicație`}
                              disabled={updateBiometricLockMutation.isPending}
                              onClick={() =>
                                void handlePatchBioLock({
                                  appLockEnabled: !lockEnabled,
                                })
                              }
                              className={cn(
                                "relative inline-flex h-[28px] w-[48px] shrink-0 rounded-full p-0.5 transition-colors duration-200 cursor-pointer touch-manipulation disabled:opacity-50",
                                lockEnabled
                                  ? "bg-[#34c759]"
                                  : "bg-black/[0.16] dark:bg-white/[0.18]"
                              )}
                            >
                              <span
                                className={cn(
                                  "inline-block h-6 w-6 rounded-full bg-white shadow-sm transform transition-transform duration-200",
                                  lockEnabled
                                    ? "translate-x-[20px]"
                                    : "translate-x-0"
                                )}
                              />
                            </button>
                          </div>

                          {lockEnabled && (
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                              <div className="p-2.5 rounded-xl bg-white dark:bg-[#1c1c1e] border border-black/[0.05] dark:border-white/[0.07] space-y-1.5 min-w-0">
                                <div className="text-[11px] font-semibold text-[#6e6e73] dark:text-[#98989d]">
                                  Dispozitive protejate automat
                                </div>
                                <div className="flex flex-wrap gap-1.5">
                                  {(
                                    [
                                      {
                                        id: "mobile_pwa" as const,
                                        label: "Telefon, Tabletă & PWA",
                                      },
                                      {
                                        id: "all" as const,
                                        label: "Toate dispozitivele",
                                      },
                                    ] as const
                                  ).map((opt) => (
                                    <button
                                      key={opt.id}
                                      type="button"
                                      disabled={
                                        updateBiometricLockMutation.isPending
                                      }
                                      onClick={() =>
                                        void handlePatchBioLock({
                                          appLockScope: opt.id,
                                        })
                                      }
                                      className={cn(
                                        "px-2.5 h-7 rounded-full text-[11.5px] font-semibold transition-all cursor-pointer touch-manipulation",
                                        lockScope === opt.id
                                          ? "bg-[#0071e3] text-white shadow-2xs"
                                          : "bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#3a3a3c] dark:text-[#d1d1d6] hover:bg-black/[0.08] dark:hover:bg-white/[0.12]"
                                      )}
                                    >
                                      {opt.label}
                                    </button>
                                  ))}
                                </div>
                              </div>

                              <div className="p-2.5 rounded-xl bg-white dark:bg-[#1c1c1e] border border-black/[0.05] dark:border-white/[0.07] space-y-1.5 min-w-0">
                                <div className="text-[11px] font-semibold text-[#6e6e73] dark:text-[#98989d]">
                                  Reblocare la minimizare pe telefon
                                </div>
                                <div className="flex flex-wrap gap-1.5 font-sans tabular-nums">
                                  {(
                                    [
                                      { sec: 0, label: "Imediat" },
                                      { sec: 15, label: "15 sec" },
                                      { sec: 120, label: "2 min" },
                                      { sec: 600, label: "10 min" },
                                    ] as const
                                  ).map((opt) => (
                                    <button
                                      key={opt.sec}
                                      type="button"
                                      disabled={
                                        updateBiometricLockMutation.isPending
                                      }
                                      onClick={() =>
                                        void handlePatchBioLock({
                                          reLockAfterSeconds: opt.sec,
                                        })
                                      }
                                      className={cn(
                                        "px-2.5 h-7 rounded-full text-[11.5px] font-semibold transition-all cursor-pointer touch-manipulation",
                                        reLockSec === opt.sec
                                          ? "bg-[#0071e3] text-white shadow-2xs"
                                          : "bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#3a3a3c] dark:text-[#d1d1d6] hover:bg-black/[0.08] dark:hover:bg-white/[0.12]"
                                      )}
                                    >
                                      {opt.label}
                                    </button>
                                  ))}
                                </div>
                              </div>
                            </div>
                          )}

                          {webAuthnSupported && currentAccId > 0 && (
                            <div className="flex items-center justify-end pt-0.5">
                              <button
                                type="button"
                                data-testid="biometric-test-lock-btn"
                                onClick={() =>
                                  lockBiometricSessionNow(currentAccId, true)
                                }
                                className="h-8 px-3.5 rounded-full bg-white dark:bg-[#1c1c1e] hover:bg-black/[0.04] dark:hover:bg-white/[0.08] border border-black/[0.08] dark:border-white/[0.12] text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center gap-1.5 transition-colors cursor-pointer touch-manipulation"
                              >
                                <BiometricDeviceIcon className="w-3.5 h-3.5 text-[#0071e3] dark:text-[#64d2ff]" />
                                <span>
                                  Testează ecranul {biometricInfo.shortLabel}{" "}
                                  acum
                                </span>
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                ) : null}
              </div>

              {/* Card PIN de acces companie */}
              <div className="border border-black/[0.05] dark:border-white/[0.07] rounded-2xl p-4 sm:p-5 bg-[#f2f2f7]/60 dark:bg-[#2c2c2e]/60 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex items-start gap-3">
                    <div className="w-9 h-9 rounded-xl bg-white dark:bg-[#3a3a3c] flex items-center justify-center text-[#0071e3] dark:text-[#0a84ff] shrink-0 shadow-2xs">
                      <Lock className="w-4 h-4" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-[14px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                          Cod PIN de acces firmă
                        </h3>
                        {pinStatus?.pinEnabled ? (
                          <>
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/10 text-emerald-700 dark:bg-emerald-500/18 dark:text-emerald-300">
                              <ShieldCheck className="w-3 h-3" />
                              PIN activ
                            </span>
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-white dark:bg-[#3a3a3c] text-[#6e6e73] dark:text-[#ebebf5]">
                              Auto-blocare la 10 min
                            </span>
                          </>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-black/[0.06] text-[#6e6e73] dark:bg-white/[0.10] dark:text-[#98989d]">
                            Inactiv
                          </span>
                        )}
                      </div>
                      <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-1 max-w-xl leading-relaxed">
                        Protejează datele firmei în birourile unde computerul sau adresa de email sunt partajate.
                        Când este activ, se va cere codul PIN la fiecare conectare și ecranul se va bloca automat după 10 minute de inactivitate.
                      </p>
                    </div>
                  </div>

                  {pinFormMode === "idle" && (
                    <div className="flex items-center gap-2 self-start sm:self-center shrink-0">
                      {pinStatus?.pinEnabled ? (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              resetPinForm();
                              setPinFormMode("change");
                            }}
                            className="apple-btn-glass px-3.5 h-8 text-[#1d1d1f] dark:text-[#f5f5f7] text-[12px] font-medium cursor-pointer"
                          >
                            Modifică PIN
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              resetPinForm();
                              setPinFormMode("disable");
                            }}
                            className="apple-btn-glass px-3.5 h-8 text-rose-600 dark:text-rose-400 text-[12px] font-medium cursor-pointer"
                          >
                            Dezactivează
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            resetPinForm();
                            setPinFormMode("set");
                          }}
                          className="apple-btn-prominent px-4 h-8 text-[12px] font-semibold cursor-pointer"
                        >
                          Setează cod acces
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {/* Formulare Setare / Modificare / Dezactivare PIN */}
                {pinFormMode !== "idle" && (
                  <div className="pt-3 border-t border-black/[0.06] dark:border-white/[0.08]">
                    {pinError && (
                      <div className="mb-3 p-2.5 rounded-xl bg-rose-500/10 border border-rose-500/25 flex items-center gap-2 text-rose-700 dark:text-rose-300 text-[12px] font-medium">
                        <AlertCircle className="w-4 h-4 shrink-0" />
                        <span>{pinError}</span>
                      </div>
                    )}

                    {(pinFormMode === "set" || pinFormMode === "change") && (
                      <form onSubmit={handleSavePin} className="space-y-3 max-w-md">
                        <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                          {pinFormMode === "set"
                            ? "Configurare cod PIN nou"
                            : "Modificare cod PIN existent"}
                        </div>

                        {pinFormMode === "change" && (
                          <div>
                            <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
                              Cod PIN actual (4 cifre)
                            </label>
                            <input
                              type="password"
                              inputMode="numeric"
                              pattern="[0-9]*"
                              maxLength={4}
                              value={pinCurrent}
                              onChange={e => {
                                const val = e.target.value.replace(/[^0-9]/g, "").slice(0, 4);
                                setPinCurrent(val);
                                if (pinError) setPinError("");
                              }}
                              required
                              placeholder="••••"
                              className="w-full px-3 h-9 text-[13px] rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none tabular-nums"
                            />
                          </div>
                        )}

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div>
                            <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
                              Cod PIN nou (exact 4 cifre)
                            </label>
                            <input
                              type="password"
                              inputMode="numeric"
                              pattern="[0-9]*"
                              maxLength={4}
                              value={pinNew}
                              onChange={e => {
                                const val = e.target.value.replace(/[^0-9]/g, "").slice(0, 4);
                                setPinNew(val);
                                if (pinError) setPinError("");
                              }}
                              required
                              placeholder="••••"
                              className="w-full px-3 h-9 text-[13px] rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none tabular-nums"
                            />
                          </div>
                          <div>
                            <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
                              Confirmă codul PIN
                            </label>
                            <input
                              type="password"
                              inputMode="numeric"
                              pattern="[0-9]*"
                              maxLength={4}
                              value={pinConfirm}
                              onChange={e => {
                                const val = e.target.value.replace(/[^0-9]/g, "").slice(0, 4);
                                setPinConfirm(val);
                                if (pinError) setPinError("");
                              }}
                              required
                              placeholder="••••"
                              className="w-full px-3 h-9 text-[13px] rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none tabular-nums"
                            />
                          </div>
                        </div>

                        <div className="flex gap-2 justify-end pt-1">
                          <button
                            type="button"
                            onClick={resetPinForm}
                            className="apple-btn-glass px-3.5 h-8 text-[12px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                          >
                            Anulează
                          </button>
                          <button
                            type="submit"
                            disabled={setPinMutation.isPending}
                            className="apple-btn-prominent px-4 h-8 text-[12px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            {setPinMutation.isPending ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <ShieldCheck className="w-3.5 h-3.5" />
                            )}
                            {pinFormMode === "set" ? "Activează PIN" : "Salvează noul PIN"}
                          </button>
                        </div>
                      </form>
                    )}

                    {pinFormMode === "disable" && (
                      <form onSubmit={handleDisablePin} className="space-y-3 max-w-md">
                        <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                          Dezactivare cod PIN de acces
                        </div>
                        <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d]">
                          Introduceți codul PIN actual pentru a confirma oprirea protecției cu PIN.
                        </p>
                        <div>
                          <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
                            Cod PIN actual
                          </label>
                          <input
                            type="password"
                            inputMode="numeric"
                            maxLength={10}
                            value={pinCurrent}
                            onChange={e => {
                              setPinCurrent(e.target.value);
                              if (pinError) setPinError("");
                            }}
                            required
                            placeholder="••••"
                            className="w-full px-3 h-9 text-[13px] rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none tabular-nums"
                          />
                        </div>

                        <div className="flex gap-2 justify-end pt-1">
                          <button
                            type="button"
                            onClick={resetPinForm}
                            className="apple-btn-glass px-3.5 h-8 text-[12px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                          >
                            Anulează
                          </button>
                          <button
                            type="submit"
                            disabled={disablePinMutation.isPending}
                            className="px-4 h-8 rounded-full bg-rose-600 hover:bg-rose-700 text-white text-[12px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            {disablePinMutation.isPending ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Lock className="w-3.5 h-3.5" />
                            )}
                            Confirmă dezactivarea
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                )}
              </div>

              {showPasswordForm ? (
                <form
                  onSubmit={handleChangePassword}
                  className="space-y-3 border border-black/[0.05] dark:border-white/[0.07] p-4 rounded-2xl bg-[#f2f2f7]/60 dark:bg-[#2c2c2e]/60"
                >
                  <h3 className="text-[14px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                    Schimbă parola
                  </h3>
                  <div>
                    <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
                      Parola curentă
                    </label>
                    <input
                      type="password"
                      value={currentPassword}
                      onChange={e => setCurrentPassword(e.target.value)}
                      required
                      className="w-full px-3 h-9 text-[13px] rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none"
                    />
                  </div>
                  <div>
                    <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
                      Parola nouă
                    </label>
                    <input
                      type="password"
                      value={newPassword}
                      onChange={e => setNewPassword(e.target.value)}
                      required
                      minLength={8}
                      className="w-full px-3 h-9 text-[13px] rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none"
                    />
                  </div>
                  <div>
                    <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
                      Confirmă parola nouă
                    </label>
                    <input
                      type="password"
                      value={confirmNewPassword}
                      onChange={e => setConfirmNewPassword(e.target.value)}
                      required
                      minLength={8}
                      className="w-full px-3 h-9 text-[13px] rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none"
                    />
                  </div>
                  <div className="flex gap-2 justify-end pt-1">
                    <button
                      type="button"
                      onClick={() => setShowPasswordForm(false)}
                      className="apple-btn-glass px-3.5 h-8 text-[12px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                    >
                      Anulează
                    </button>
                    <button
                      type="submit"
                      disabled={changePasswordMutation.isPending}
                      className="apple-btn-prominent px-4 h-8 text-[12px] font-semibold inline-flex items-center justify-center min-w-[85px] cursor-pointer"
                    >
                      {changePasswordMutation.isPending ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        "Salvează"
                      )}
                    </button>
                  </div>
                </form>
              ) : (
                <div className="flex items-center justify-between py-3 border-b border-black/[0.05] dark:border-white/[0.07]">
                  <div>
                    <div className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                      Schimbă parola
                    </div>
                    <div className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                      Actualizează parola contului tău
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowPasswordForm(true)}
                    className="apple-btn-glass inline-flex items-center gap-1.5 px-4 h-8 text-[#1d1d1f] dark:text-[#f5f5f7] text-[12px] font-medium cursor-pointer"
                  >
                    Schimbă
                    <ChevronRight className="w-3 h-3" />
                  </button>
                </div>
              )}

              {[
                {
                  label: "Autentificare în doi pași (2FA)",
                  desc: "Adaugă un strat extra de securitate",
                  action: "Activează",
                },
                {
                  label: "Sesiuni active",
                  desc: "Gestionează dispozitivele conectate",
                  action: "Vezi",
                },
                {
                  label: "Log activitate",
                  desc: "Istoricul acțiunilor din cont",
                  action: "Descarcă",
                },
              ].map((item, idx) => (
                <div
                  key={idx}
                  className="flex items-center justify-between py-3 border-b border-black/[0.05] dark:border-white/[0.07] last:border-0"
                >
                  <div>
                    <div className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                      {item.label}
                    </div>
                    <div className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                      {item.desc}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      toast.info(item.label, {
                        description: "Funcție disponibilă în curând",
                      })
                    }
                    className="apple-btn-glass inline-flex items-center gap-1.5 px-4 h-8 text-[#1d1d1f] dark:text-[#f5f5f7] text-[12px] font-medium cursor-pointer"
                  >
                    {item.action}
                    <ChevronRight className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Team & Granular Roles tab */}
          {activeTab === "team" && (
            <div className="apple-surface p-5 sm:p-6 space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h2 className="text-[15px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                      Echipă & Roluri pe Firmă
                    </h2>
                    {(currentTenantData?.name || settings.name) && (
                      <span className="px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-[#0071e3]/10 text-[#0071e3] dark:bg-[#0a84ff]/20 dark:text-[#64d2ff] truncate max-w-[260px]">
                        {currentTenantData?.name || settings.name}
                      </span>
                    )}
                  </div>
                  <p className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d] mt-1 leading-relaxed max-w-2xl">
                    Permisiunile sunt izolate strict pe firma activă. Colegii cu
                    rol de Facturare sau Gestiune pot opera documentele zilnice
                    și scana bonuri fiscale OCR, fără acces la soldurile bancare
                    PSD2, extrasele de cont sau P&L-ul managerial.
                  </p>
                </div>

                {myTeamPerms?.canManageTeamAndSecurity && (
                  <button
                    type="button"
                    onClick={() => {
                      setAddMemberError("");
                      setShowAddMemberDialog(true);
                    }}
                    className="apple-btn-prominent h-9 px-4 inline-flex items-center justify-center gap-2 text-[12.5px] font-semibold shrink-0 self-start cursor-pointer touch-manipulation"
                  >
                    <UserPlus className="w-3.5 h-3.5" />
                    <span>Adaugă Coleg pe Firmă</span>
                  </button>
                )}
              </div>

              {/* Compact Role Profiles Legend Grid */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {TEAM_ROLE_DEFINITIONS.map((roleDef) => {
                  const isRestrictedBanking =
                    roleDef.id === "facturare" || roleDef.id === "gestiune";
                  return (
                    <div
                      key={roleDef.id}
                      className="p-3.5 rounded-2xl border border-black/[0.05] dark:border-white/[0.07] bg-[#f2f2f7]/60 dark:bg-[#2c2c2e]/60 space-y-1.5 min-w-0"
                    >
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <span className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                          {roleDef.shortBadge}
                        </span>
                        <span
                          className={cn(
                            "px-2 py-0.5 rounded-full text-[10.5px] font-medium",
                            roleDef.id === "admin"
                              ? "bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/18 dark:text-emerald-300"
                              : isRestrictedBanking
                              ? "bg-amber-500/12 text-amber-800 dark:bg-amber-500/18 dark:text-amber-300"
                              : "bg-sky-500/12 text-sky-700 dark:bg-sky-500/18 dark:text-sky-300"
                          )}
                        >
                          {roleDef.bankingNote}
                        </span>
                      </div>
                      <p className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] leading-relaxed">
                        {roleDef.summary}
                      </p>
                    </div>
                  );
                })}
              </div>

              {/* Team Members List or Non-Admin Notice */}
              {isLoadingTeamPerms ? (
                <div className="flex items-center gap-2 py-6 justify-center text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Se verifică permisiunile pe firmă...</span>
                </div>
              ) : !myTeamPerms?.canManageTeamAndSecurity ? (
                <div className="p-4 rounded-2xl border border-black/[0.06] dark:border-white/[0.08] bg-[#f2f2f7]/60 dark:bg-[#2c2c2e]/60 flex items-start gap-3">
                  <ShieldAlert className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                  <div className="space-y-1 min-w-0">
                    <div className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                      Rolul tău activ pe această firmă:{" "}
                      {TEAM_ROLE_DEFINITIONS.find(
                        (r) => r.id === myTeamPerms?.teamRole
                      )?.shortBadge || "Membru echipă"}
                    </div>
                    <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d] leading-relaxed">
                      Doar utilizatorii cu rol de Administrator complet pe
                      această firmă pot adăuga colegi noi sau modifica rolurile
                      existente.
                    </p>
                  </div>
                </div>
              ) : isLoadingTeamMembers ? (
                <div className="flex items-center gap-2 py-6 justify-center text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Se încarcă membrii echipei...</span>
                </div>
              ) : (
                <div className="space-y-2.5 pt-1">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] font-sans tabular-nums">
                      Membri asociați pe firmă ({teamMembers?.length || 0})
                    </h3>
                  </div>

                  {!teamMembers || teamMembers.length === 0 ? (
                    <div className="p-5 rounded-2xl border border-dashed border-black/[0.10] dark:border-white/[0.12] text-center text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
                      Nu există încă alți colegi adăugați pe această firmă.
                      Apasă pe „Adaugă Coleg pe Firmă” pentru a acorda acces
                      controlat.
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {teamMembers.map((member) => {
                        const isSelf =
                          Boolean(currentAccount?.id) &&
                          member.userId === Number(currentAccount?.id);
                        const isSuperadminAccount =
                          member.accountRole === "superadmin";
                        const isBusy =
                          updatingMembershipId === member.membershipId;

                        return (
                          <div
                            key={member.membershipId}
                            className={cn(
                              "p-3.5 sm:p-4 rounded-2xl border border-black/[0.05] dark:border-white/[0.07] bg-[#f2f2f7]/65 dark:bg-[#2c2c2e]/65 flex flex-col lg:flex-row lg:items-center justify-between gap-3 transition-opacity",
                              !member.isActive && "opacity-65"
                            )}
                          >
                            <div className="flex items-start gap-3 min-w-0 flex-1">
                              <div
                                aria-hidden="true"
                                className="w-9 h-9 rounded-full bg-white dark:bg-[#3a3a3c] border border-black/[0.05] dark:border-white/[0.08] flex items-center justify-center text-[#0071e3] dark:text-[#64d2ff] shrink-0"
                              >
                                <User className="w-4 h-4" />
                              </div>
                              <div className="min-w-0 flex-1 space-y-0.5">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                                    {member.displayName || member.email}
                                  </span>
                                  {isSelf && (
                                    <span className="px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-[#0071e3]/12 text-[#0071e3] dark:bg-[#0a84ff]/20 dark:text-[#64d2ff]">
                                      Contul tău
                                    </span>
                                  )}
                                  {member.isActive ? (
                                    <span className="px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/18 dark:text-emerald-300">
                                      Activ
                                    </span>
                                  ) : (
                                    <span className="px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-black/[0.08] text-[#6e6e73] dark:bg-white/[0.12] dark:text-[#98989d]">
                                      Suspendat
                                    </span>
                                  )}
                                  {member.passkeyCount > 0 && (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium font-sans tabular-nums bg-indigo-500/12 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300">
                                      <Fingerprint className="w-3 h-3" />
                                      Passkey ({member.passkeyCount})
                                    </span>
                                  )}
                                </div>
                                <div className="text-[12px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums truncate">
                                  {member.email}
                                  {member.lastLoginAt
                                    ? ` · Ultima conectare: ${formatRoTimestamp(
                                        member.lastLoginAt
                                      )}`
                                    : " · Fără conectare recentă"}
                                </div>
                              </div>
                            </div>

                            <div className="flex flex-wrap sm:flex-nowrap items-center gap-3 shrink-0">
                              <div className="w-full sm:w-[220px] min-w-0">
                                <Select
                                  value={member.teamRole}
                                  disabled={isSuperadminAccount || isBusy}
                                  onValueChange={(val) =>
                                    handleChangeMemberRole(
                                      member,
                                      val as GranularTeamRole
                                    )
                                  }
                                >
                                  <SelectTrigger
                                    size="sm"
                                    aria-label={`Rol pe firmă pentru ${member.email}`}
                                    className="w-full text-[12.5px] font-medium"
                                  >
                                    <SelectValue placeholder="Alege rolul" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {TEAM_ROLE_DEFINITIONS.map((r) => (
                                      <SelectItem key={r.id} value={r.id}>
                                        {r.shortBadge}
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </div>

                              <div className="flex items-center gap-2 shrink-0">
                                <span className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] select-none">
                                  Acces
                                </span>
                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={member.isActive}
                                  aria-label={`Comută accesul pe firmă pentru ${member.email}`}
                                  title={
                                    isSelf
                                      ? "Nu îți poți dezactiva propriul acces"
                                      : isSuperadminAccount
                                      ? "Accesul Superadmin este permanent activ"
                                      : member.isActive
                                      ? "Suspendă accesul pe această firmă"
                                      : "Reactivează accesul pe această firmă"
                                  }
                                  disabled={
                                    isSelf || isSuperadminAccount || isBusy
                                  }
                                  onClick={() =>
                                    handleToggleMemberActive(member)
                                  }
                                  style={
                                    member.isActive
                                      ? {
                                          backgroundColor:
                                            "var(--tenant-theme-color, #0071e3)",
                                        }
                                      : undefined
                                  }
                                  className={cn(
                                    "relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed touch-manipulation",
                                    member.isActive
                                      ? ""
                                      : "bg-black/[0.14] dark:bg-white/[0.18]"
                                  )}
                                >
                                  <span
                                    className={cn(
                                      "inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform",
                                      member.isActive
                                        ? "translate-x-6"
                                        : "translate-x-1"
                                    )}
                                  />
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Portal Contabil tab */}
          {activeTab === "accountant" && (
            <div className="apple-surface p-5 sm:p-6 space-y-5">
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <h2 className="text-[15px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                    Portalul contabilului
                  </h2>
                  <span className="px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/10 text-emerald-700 dark:bg-emerald-500/18 dark:text-emerald-300">
                    Vizualizare securizată
                  </span>
                </div>
                <p className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d] mt-1 leading-relaxed">
                  Oferă contabilului un link securizat protejat prin cod PIN. Contabilul poate vizualiza facturile primite, descărca fișele NIR, fișierele PDF și XML-ul pentru SAGA C, fără acces la restul aplicației.
                </p>
              </div>

              {/* Activare Portal */}
              <div className="flex items-center justify-between py-3.5 border-b border-black/[0.05] dark:border-white/[0.07]">
                <div className="pr-4">
                  <div className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                    Stare portal
                  </div>
                  <div className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                    Activează sau dezactivează accesul contabilului pe baza link-ului.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setPortalEnabled(!portalEnabled)}
                  style={
                    portalEnabled
                      ? { backgroundColor: "var(--tenant-theme-color, #16a34a)" }
                      : undefined
                  }
                  className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none cursor-pointer ${
                    portalEnabled ? "" : "bg-black/[0.12] dark:bg-white/[0.16]"
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform ${
                      portalEnabled ? "translate-x-6" : "translate-x-1"
                    }`}
                  />
                </button>
              </div>

              {/* Mod Interfață Portal (Normală vs SAGA) */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 py-3.5 border-b border-black/[0.05] dark:border-white/[0.07]">
                <div className="pr-4">
                  <div className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                    Interfață implicită portal
                  </div>
                  <div className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                    Alegeți interfața în care se deschide automat portalul pentru contabil, fără comutare manuală.
                  </div>
                </div>
                <div
                  role="group"
                  aria-label="Interfață implicită portal contabil"
                  className="apple-segmented self-start sm:self-auto shrink-0"
                >
                  <button
                    type="button"
                    data-active={portalViewMode === "modern"}
                    onClick={() => handleChangePortalViewMode("modern")}
                    disabled={updateAccountantConfigMutation.isPending}
                    className="apple-segmented-item px-3.5"
                  >
                    <LayoutGrid className="w-3.5 h-3.5" />
                    <span>Interfață Normală</span>
                  </button>
                  <button
                    type="button"
                    data-active={portalViewMode === "saga"}
                    onClick={() => handleChangePortalViewMode("saga")}
                    disabled={updateAccountantConfigMutation.isPending}
                    className="apple-segmented-item px-3.5"
                  >
                    <Database className="w-3.5 h-3.5" />
                    <span>Interfață SAGA</span>
                  </button>
                </div>
              </div>

              {/* Link de acces */}
              <div className="space-y-3 py-3 border-b border-black/[0.05] dark:border-white/[0.07]">
                <div>
                  <label className="block text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                    Link de acces contabil
                  </label>
                  <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                    Trimiteți acest link contabilului pe WhatsApp sau Email.
                  </p>
                </div>
                <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
                  <div className="flex-1 min-w-0 px-3.5 py-2 rounded-xl bg-[#f2f2f7] dark:bg-[#2c2c2e] border border-black/[0.06] dark:border-white/[0.08] tabular-nums text-[12.5px] text-[#1d1d1f] dark:text-[#f5f5f7] select-all truncate">
                    {portalShareUrl || "Se generează link-ul..."}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      if (!portalShareUrl) return;
                      navigator.clipboard.writeText(portalShareUrl);
                      setIsCopiedPortalLink(true);
                      toast.success("Link-ul portalului a fost copiat în clipboard!");
                      setTimeout(() => setIsCopiedPortalLink(false), 2000);
                    }}
                    className="apple-btn-glass inline-flex items-center gap-1.5 h-9 px-4 text-[#1d1d1f] dark:text-[#f5f5f7] text-[12.5px] font-medium shrink-0 cursor-pointer"
                  >
                    {isCopiedPortalLink ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-500" />
                        <span>Copiat</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        <span>Copiază</span>
                      </>
                    )}
                  </button>
                  <a
                    href={portalShareUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="apple-btn-prominent h-9 px-4 inline-flex items-center gap-1.5 text-[12.5px] font-semibold shrink-0"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Deschide Portalul</span>
                  </a>
                </div>
              </div>

              {/* Cod / Identificator URL Personalizat */}
              {(() => {
                const rawExampleBase = (settings.name || currentTenantData?.name || "")
                  .normalize("NFD")
                  .replace(/[\u0300-\u036f]/g, "")
                  .toLowerCase()
                  .replace(/\b(s\.?r\.?l\.?|s\.?a\.?|s\.?c\.?|p\.?f\.?a\.?|i\.?i\.?|workspace)\b/g, " ")
                  .replace(/[^a-z0-9]+/g, "-")
                  .replace(/^-+|-+$/g, "");
                const portalSlugExample1 = rawExampleBase || "firma-mea";
                const portalSlugExample2 = rawExampleBase
                  ? `contabilitate-${rawExampleBase.split("-").slice(0, 2).join("-")}`
                  : "contabilitate-firma";
                const portalHostPrefix =
                  typeof window !== "undefined" && window.location?.host
                    ? `${window.location.host}/contabil/`
                    : "facturaspv.ro/contabil/";

                return (
                  <div className="space-y-2 py-3 border-b border-black/[0.05] dark:border-white/[0.07]">
                    <label className="block text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                      Identificator URL personalizat (codul din link)
                    </label>
                    <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d]">
                      Puteți personaliza codul din link cu denumirea firmei sau orice text doriți (ex:{" "}
                      <code className="font-sans font-semibold tabular-nums px-1.5 py-0.5 rounded bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7]">
                        {portalSlugExample1}
                      </code>
                      ,{" "}
                      <code className="font-sans font-semibold tabular-nums px-1.5 py-0.5 rounded bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7]">
                        {portalSlugExample2}
                      </code>
                      ).
                    </p>
                    <div className="flex items-center max-w-md">
                      <span className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d] tabular-nums select-none px-3 py-2 rounded-l-xl bg-[#e5e5ea] dark:bg-[#3a3a3c] border border-r-0 border-black/[0.06] dark:border-white/[0.08]">
                        {portalHostPrefix}
                      </span>
                      <input
                        type="text"
                        value={portalSlug}
                        onChange={(e) =>
                          setPortalSlug(
                            e.target.value
                              .toLowerCase()
                              .replace(/\s+/g, "-")
                              .replace(/[^a-z0-9-_]/g, "")
                          )
                        }
                        placeholder="cod-firma"
                        className="flex-1 min-w-0 px-3 py-2 rounded-r-xl bg-[#f2f2f7] dark:bg-[#2c2c2e] border border-black/[0.06] dark:border-white/[0.08] tabular-nums text-[12.5px] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none"
                      />
                    </div>
                    <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                      Sau puteți{" "}
                      <button
                        type="button"
                        onClick={() => handleSavePortalConfig(true)}
                        disabled={updateAccountantConfigMutation.isPending}
                        className="text-[#0071e3] dark:text-[#64d2ff] hover:underline cursor-pointer"
                      >
                        genera automat un cod aleator nou
                      </button>
                      .
                    </div>
                  </div>
                );
              })()}

              {/* Cod PIN Securitate */}
              <div className="space-y-3 py-2">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div>
                    <label className="block text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                      Cod PIN acces contabil (4 cifre)
                    </label>
                    <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                      {accountantPortalConfig?.hasPin
                        ? "Protecția prin cod PIN este activată. Pentru a schimba codul, introduceți un PIN nou de 4 cifre și salvați."
                        : "Setați un cod PIN de 4 cifre pentru a bloca accesul neautorizat la documente."}
                    </p>
                  </div>
                  {accountantPortalConfig?.hasPin && (
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/10 text-emerald-700 dark:bg-emerald-500/18 dark:text-emerald-300">
                      <Lock className="w-3 h-3" />
                      PIN activ
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-3 max-w-sm flex-wrap">
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={4}
                    value={portalPin}
                    onChange={(e) => setPortalPin(e.target.value.replace(/\D/g, "").slice(0, 4))}
                    placeholder="ex: 1234"
                    className="w-36 px-3 py-2 rounded-xl bg-[#f2f2f7] dark:bg-[#2c2c2e] border border-black/[0.06] dark:border-white/[0.08] text-center tabular-nums font-bold tracking-widest text-[#1d1d1f] dark:text-[#f5f5f7] text-base outline-none"
                  />
                  <span className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                    {portalPin.length === 4 ? "Gata de actualizare" : "Maxim 4 cifre"}
                  </span>
                  {accountantPortalConfig?.hasPin && (
                    <button
                      type="button"
                      onClick={() => handleSavePortalConfig(false, true)}
                      disabled={updateAccountantConfigMutation.isPending}
                      className="text-xs text-rose-600 dark:text-rose-400 hover:underline cursor-pointer"
                    >
                      Elimină PIN-ul
                    </button>
                  )}
                </div>
              </div>

              {/* Buton Salvare */}
              <div className="pt-4 border-t border-black/[0.05] dark:border-white/[0.07] flex justify-end">
                <button
                  type="button"
                  onClick={() => handleSavePortalConfig(false)}
                  disabled={updateAccountantConfigMutation.isPending}
                  className="apple-btn-prominent inline-flex items-center gap-2 px-5 h-9 font-semibold text-[13px] disabled:opacity-50 cursor-pointer"
                >
                  {updateAccountantConfigMutation.isPending && (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  )}
                  <span>Salvează modificările</span>
                </button>
              </div>
            </div>
          )}

          {/* GDPR tab */}
          {activeTab === "gdpr" && (
            <div className="apple-surface p-5 sm:p-6 space-y-5">
              <div>
                <h2 className="text-[15px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                  Confidențialitate & date personale
                </h2>
                <p className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d] mt-1">
                  Gestionează datele contului tău conform normelor GDPR.
                </p>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-3 py-3 border-b border-black/[0.05] dark:border-white/[0.07]">
                  <div className="pr-4">
                    <div className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                      Exportă datele mele
                    </div>
                    <div className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                      Descarcă o copie completă a datelor tale (facturi, clienți, istoric) în format JSON.
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleExportData}
                    disabled={exportDataMutation.isPending}
                    className="apple-btn-glass inline-flex items-center justify-center gap-1.5 px-4 h-8 text-[#1d1d1f] dark:text-[#f5f5f7] text-[12px] font-medium whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {exportDataMutation.isPending ? "Se descarcă..." : "Exportă JSON"}
                  </button>
                </div>

                <div className="flex items-center justify-between gap-3 py-3">
                  <div className="pr-4">
                    <div className="text-[13.5px] font-semibold text-rose-600 dark:text-rose-400">
                      Șterge contul
                    </div>
                    <div className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                      Șterge permanent datele de autentificare. Facturile emise vor fi păstrate anonimizat conform obligațiilor fiscale (10 ani).
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setDeleteConfirmText("");
                      setShowDeleteAccountDialog(true);
                    }}
                    disabled={deleteAccountMutation.isPending}
                    className="apple-btn-glass inline-flex items-center justify-center gap-1.5 px-4 h-8 text-rose-600 dark:text-rose-400 text-[12px] font-medium whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {deleteAccountMutation.isPending ? "Se șterge..." : "Șterge contul"}
                  </button>
                </div>
              </div>
            </div>
          )}

          <AlertDialog
            open={Boolean(passkeyToDelete)}
            onOpenChange={(open) => {
              if (!open) setPasskeyToDelete(null);
            }}
          >
            <AlertDialogContent className="bg-white dark:bg-[#1c1c1e] border border-black/[0.08] dark:border-white/[0.10] rounded-2xl">
              <AlertDialogHeader>
                <AlertDialogTitle className="text-[#1d1d1f] dark:text-[#f5f5f7]">
                  Revocă Passkey-ul „{passkeyToDelete?.deviceName}”?
                </AlertDialogTitle>
                <AlertDialogDescription className="text-[#6e6e73] dark:text-[#98989d]">
                  Nu te vei mai putea autentifica cu {biometricInfo.shortLabel}{" "}
                  folosind această cheie până când nu o activezi din nou din
                  Setări. Autentificarea cu email și parolă rămâne activă.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel
                  onClick={() => setPasskeyToDelete(null)}
                  className="rounded-full apple-btn-glass text-[#1d1d1f] dark:text-[#f5f5f7]"
                >
                  Anulează
                </AlertDialogCancel>
                <Button
                  type="button"
                  variant="destructive"
                  disabled={deleteMyPasskeyMutation.isPending}
                  onClick={handleConfirmDeletePasskey}
                  className="rounded-full bg-rose-600 hover:bg-rose-700 text-white"
                >
                  {deleteMyPasskeyMutation.isPending
                    ? "Se revocă..."
                    : "Revocă Passkey"}
                </Button>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          <Dialog
            open={showAddMemberDialog}
            onOpenChange={(open) => {
              setShowAddMemberDialog(open);
              if (!open) setAddMemberError("");
            }}
          >
            <DialogContent className="sm:max-w-lg max-h-[90dvh] overflow-y-auto overscroll-contain">
              <DialogHeader>
                <DialogTitle className="text-[#1d1d1f] dark:text-[#f5f5f7] text-[17px]">
                  Adaugă Coleg pe Firmă
                </DialogTitle>
                <DialogDescription className="text-[#6e6e73] dark:text-[#98989d] text-[12.5px]">
                  Acordă acces controlat pe{" "}
                  <strong className="text-[#1d1d1f] dark:text-[#f5f5f7]">
                    {currentTenantData?.name || settings.name || "firma curentă"}
                  </strong>
                  . După prima conectare, colegul își poate activa Face ID sau
                  Touch ID.
                </DialogDescription>
              </DialogHeader>

              <form onSubmit={handleAddTeamMember} className="space-y-4">
                {addMemberError && (
                  <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/25 flex items-start gap-2 text-rose-700 dark:text-rose-300 text-[12px] font-medium">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{addMemberError}</span>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label
                      htmlFor="team-member-name"
                      className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1"
                    >
                      Nume afișat
                    </label>
                    <input
                      id="team-member-name"
                      type="text"
                      maxLength={160}
                      value={newMemberName}
                      onChange={(e) => setNewMemberName(e.target.value)}
                      placeholder="ex: Elena Popescu"
                      className="w-full px-3 h-10 text-[16px] sm:text-[13.5px] rounded-xl border border-black/[0.08] dark:border-white/[0.10] bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7] placeholder:text-[#8e8e93] outline-none"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="team-member-email"
                      className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1"
                    >
                      Email coleg *
                    </label>
                    <input
                      id="team-member-email"
                      type="email"
                      required
                      value={newMemberEmail}
                      onChange={(e) => setNewMemberEmail(e.target.value)}
                      placeholder="coleg@firma.ro"
                      className="w-full px-3 h-10 text-[16px] sm:text-[13.5px] font-sans tabular-nums rounded-xl border border-black/[0.08] dark:border-white/[0.10] bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7] placeholder:text-[#8e8e93] outline-none"
                    />
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block">
                    Rol pe firmă *
                  </label>
                  <div className="grid grid-cols-1 gap-2">
                    {TEAM_ROLE_DEFINITIONS.map((roleOpt) => {
                      const selected = newMemberRole === roleOpt.id;
                      const isRestricted =
                        roleOpt.id === "facturare" || roleOpt.id === "gestiune";
                      return (
                        <button
                          key={roleOpt.id}
                          type="button"
                          onClick={() => setNewMemberRole(roleOpt.id)}
                          className={cn(
                            "w-full text-left p-3 rounded-xl border transition-all cursor-pointer touch-manipulation",
                            selected
                              ? "border-[#0071e3] dark:border-[#0a84ff] bg-[#0071e3]/[0.06] dark:bg-[#0a84ff]/[0.14]"
                              : "border-black/[0.07] dark:border-white/[0.09] bg-[#f2f2f7]/60 dark:bg-[#2c2c2e]/60 hover:bg-[#f2f2f7] dark:hover:bg-[#2c2c2e]"
                          )}
                        >
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <div className="flex items-center gap-2">
                              <span
                                className={cn(
                                  "w-4 h-4 rounded-full border flex items-center justify-center shrink-0",
                                  selected
                                    ? "border-[#0071e3] bg-[#0071e3] text-white"
                                    : "border-black/25 dark:border-white/30"
                                )}
                              >
                                {selected && <Check className="w-2.5 h-2.5" />}
                              </span>
                              <span className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                {roleOpt.shortBadge}
                              </span>
                            </div>
                            <span
                              className={cn(
                                "px-2 py-0.5 rounded-full text-[10.5px] font-medium",
                                roleOpt.id === "admin"
                                  ? "bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/18 dark:text-emerald-300"
                                  : isRestricted
                                  ? "bg-amber-500/12 text-amber-800 dark:bg-amber-500/18 dark:text-amber-300"
                                  : "bg-sky-500/12 text-sky-700 dark:bg-sky-500/18 dark:text-sky-300"
                              )}
                            >
                              {roleOpt.bankingNote}
                            </span>
                          </div>
                          <p className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] mt-1 pl-6 leading-relaxed">
                            {roleOpt.summary}
                          </p>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="team-member-password"
                    className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1"
                  >
                    Parolă inițială (doar pentru coleg fără cont existent)
                  </label>
                  <input
                    id="team-member-password"
                    type="password"
                    autoComplete="new-password"
                    value={newMemberPassword}
                    onChange={(e) => setNewMemberPassword(e.target.value)}
                    placeholder="Minim 8 caractere (lasă gol dacă are deja cont)"
                    className="w-full px-3 h-10 text-[16px] sm:text-[13.5px] rounded-xl border border-black/[0.08] dark:border-white/[0.10] bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7] placeholder:text-[#8e8e93] outline-none"
                  />
                  <p className="text-[11px] text-[#6e6e73] dark:text-[#98989d] mt-1 leading-relaxed">
                    Dacă adresa de email are deja un cont SmartInvoice, parola
                    actuală a colegului nu se modifică și contul este asociat
                    automat acestei firme.
                  </p>
                </div>

                <DialogFooter className="pt-2">
                  <button
                    type="button"
                    onClick={() => setShowAddMemberDialog(false)}
                    className="apple-btn-glass px-4 h-9 text-[12.5px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                  >
                    Anulează
                  </button>
                  <button
                    type="submit"
                    disabled={addTeamMemberMutation.isPending}
                    className="apple-btn-prominent px-5 h-9 text-[12.5px] font-semibold inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                  >
                    {addTeamMemberMutation.isPending ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        <span>Se salvează...</span>
                      </>
                    ) : (
                      <>
                        <UserPlus className="w-3.5 h-3.5" />
                        <span>Salvează Colegul</span>
                      </>
                    )}
                  </button>
                </DialogFooter>
              </form>
            </DialogContent>
          </Dialog>

          <AlertDialog
            open={showDeleteAccountDialog}
            onOpenChange={(open) => {
              setShowDeleteAccountDialog(open);
              if (!open) setDeleteConfirmText("");
            }}
          >
            <AlertDialogContent className="bg-white dark:bg-[#1c1c1e] border border-black/[0.08] dark:border-white/[0.10] rounded-2xl">
              <AlertDialogHeader>
                <AlertDialogTitle className="text-[#1d1d1f] dark:text-[#f5f5f7]">
                  Șterge definitiv contul?
                </AlertDialogTitle>
                <AlertDialogDescription className="text-[#6e6e73] dark:text-[#98989d]">
                  Ești sigur că vrei să-ți ștergi definitiv contul? Acest proces este ireversibil.
                  Scrie cuvântul <strong>STERGE</strong> pentru a confirma.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <Input
                value={deleteConfirmText}
                onChange={(e) => setDeleteConfirmText(e.target.value)}
                placeholder="STERGE"
                autoComplete="off"
                className="tabular-nums bg-[#f2f2f7] dark:bg-[#2c2c2e] border-black/[0.06] dark:border-white/[0.08]"
              />
              <AlertDialogFooter>
                <AlertDialogCancel
                  onClick={() => setDeleteConfirmText("")}
                  className="rounded-full apple-btn-glass text-[#1d1d1f] dark:text-[#f5f5f7]"
                >
                  Anulează
                </AlertDialogCancel>
                <Button
                  type="button"
                  variant="destructive"
                  disabled={deleteConfirmText !== "STERGE" || deleteAccountMutation.isPending}
                  onClick={handleDeleteAccount}
                  className="rounded-full bg-red-600 hover:bg-red-700 text-white"
                >
                  {deleteAccountMutation.isPending ? "Se șterge..." : "Șterge definitiv contul"}
                </Button>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          {/* Save button */}
          {(activeTab === "company" ||
            activeTab === "pf" ||
            activeTab === "invoicing" ||
            activeTab === "localization") && (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={activeTab === "pf" ? handleSavePf : handleSave}
                disabled={activeTab === "pf" ? savingPf : saving}
                className="apple-btn-prominent inline-flex items-center gap-1.5 px-5 h-9 text-[13px] font-semibold disabled:opacity-60 cursor-pointer"
              >
                {(activeTab === "pf" ? savingPf : saving) ? (
                  <span className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                ) : (
                  <Check className="w-3.5 h-3.5" />
                )}
                {activeTab === "pf" && !entityPair?.pf
                  ? "Salvează și activează Persoana Fizică"
                  : "Salvează"}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function BankAccountsSection({
  subtitle,
  accounts,
  onAdd,
  onUpdate,
  onRemove,
}: {
  subtitle: string;
  accounts: BankAccount[];
  onAdd: () => void;
  onUpdate: (index: number, field: keyof BankAccount, val: any) => void;
  onRemove: (index: number) => void;
}) {
  return (
    <div className="pt-4 border-t border-black/[0.05] dark:border-white/[0.07] space-y-3">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div>
          <h3 className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
            Date bancare & conturi (IBAN)
          </h3>
          <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d]">{subtitle}</p>
        </div>
        <button
          type="button"
          onClick={onAdd}
          className="apple-btn-glass inline-flex items-center gap-1.5 px-3.5 h-8 text-[12px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          Adaugă cont / IBAN
        </button>
      </div>

      <div className="space-y-2.5">
        {accounts.map((acc, idx) => (
          <div
            key={acc.id || idx}
            className="p-3.5 bg-[#f2f2f7] dark:bg-[#2c2c2e] border border-black/[0.05] dark:border-white/[0.07] rounded-2xl space-y-2.5 relative"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                  Cont {idx + 1}
                </span>
                {idx === 0 && (
                  <span className="px-2 py-0.5 text-[10.5px] font-medium rounded-full bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/18 dark:text-emerald-300">
                    Principal
                  </span>
                )}
              </div>
              {accounts.length > 1 && (
                <button
                  type="button"
                  onClick={() => onRemove(idx)}
                  className="text-[#8e8e93] hover:text-rose-500 p-1 transition-colors cursor-pointer"
                  title="Șterge acest cont"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end">
              <div className="sm:col-span-3">
                <label className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
                  Valută
                </label>
                <select
                  value={acc.currency || "RON"}
                  onChange={e => onUpdate(idx, "currency", e.target.value)}
                  className="w-full h-9 px-2.5 text-[12.5px] font-semibold rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none cursor-pointer"
                >
                  <option value="RON">RON (Lei)</option>
                  <option value="EUR">EUR (€)</option>
                  <option value="USD">USD ($)</option>
                  <option value="GBP">GBP (£)</option>
                  <option value="CHF">CHF</option>
                </select>
              </div>
              <div className="sm:col-span-5">
                <label className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
                  IBAN
                </label>
                <input
                  type="text"
                  value={acc.iban}
                  onChange={e => onUpdate(idx, "iban", e.target.value.toUpperCase())}
                  placeholder="RO49AAAA..."
                  className="w-full h-9 px-3 text-[12.5px] tabular-nums rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] placeholder:text-[#8e8e93] outline-none"
                />
              </div>
              <div className="sm:col-span-4">
                <label className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
                  Bancă
                </label>
                <input
                  type="text"
                  value={acc.bank}
                  onChange={e => onUpdate(idx, "bank", e.target.value)}
                  placeholder="ex: Unicredit, BCR..."
                  className="w-full h-9 px-3 text-[12.5px] rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] placeholder:text-[#8e8e93] outline-none"
                />
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function SettingField({
  label,
  value,
  onChange,
  placeholder,
  mono,
  autocomplete,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  mono?: boolean;
  autocomplete?: string;
}) {
  return (
    <div>
      <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] block mb-1">
        {label}
      </label>
      <input
        value={value}
        onChange={e => onChange(e.target.value)}
        placeholder={placeholder}
        autoComplete={autocomplete || "on"}
        className={`w-full px-3 h-9 text-[13px] rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-[#f2f2f7] dark:bg-[#2c2c2e] outline-none text-[#1d1d1f] dark:text-[#f5f5f7] placeholder:text-[#8e8e93] transition-all${
          mono ? " tabular-nums" : ""
        }`}
      />
    </div>
  );
}
