// DashboardLayout — Slate Command Center + Auth Integration
// Fixed sidebar (240px) + main content area
// Design: slate-900 sidebar, white content, blue-600 accents

import { useState, useEffect, useMemo, useRef } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { cn } from "@/lib/utils";
import { useTheme } from "@/contexts/ThemeContext";
import { useAuth } from "@/_core/hooks/useAuth";
import { trpc } from "@/lib/trpc";
import { FacturaSpvLogo } from "@/components/FacturaSpvLogo";
import {
  LayoutDashboard,
  FileText,
  FileOutput,
  Users,
  Settings,
  LogOut,
  ChevronRight,
  ArrowLeft,
  Menu,
  MapPin,
  Search,
  Plus,
  Archive,
  ShieldCheck,
  Inbox,
  FileSignature,
  Globe2,
  Bell,
  AlertCircle,
  RefreshCcw,
  Plug,
  TrendingUp,
  ClipboardCheck,
  PackageOpen,
  Package,
  Globe,
  Building2,
  Moon,
  Sun,
  X,
  Mail,
  UtensilsCrossed,
  Truck,
  BookOpen,
  ShoppingBag,
  Grid3X3,
  ChefHat,
  Settings2,
  Box,
  MonitorSmartphone,
  Key,
  Database,
  Coins,
  Receipt,
  Landmark,
  Lock,
  User,
  Check,
  CheckCheck,
  Maximize2,
  Minimize2,
  ChevronDown,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { BnrExchangeRateHeader } from "./BnrExchangeRateHeader";
import { CompanyPinLockModal } from "./CompanyPinLockModal";
import { BiometricAppLockScreen } from "./BiometricAppLockScreen";
import BankStatementDetailModal, {
  type PendingBalanceNoticeMeta,
} from "./BankStatementDetailModal";
import DocumentModalPreview from "./DocumentModalPreview";
import {
  BIOMETRIC_LOCK_EVENT,
  isBiometricSessionForceLocked,
  isBiometricSessionUnlocked,
  isMobileOrTabletOrStandalonePwa,
  isWebAuthnSupported,
  lockBiometricSessionNow,
  markBiometricSessionUnlocked,
} from "@/lib/webauthnClient";

function getTenantDisplayMeta(t: any, fallbackEmail?: string) {
  let s: any = {};
  try {
    if (t?.settings) {
      s = typeof t.settings === "string" ? JSON.parse(t.settings) : t.settings;
    }
  } catch {}
  const cleanCode = String(t?.cui || "").replace(/^RO/i, "").trim();
  const isPf = s?.entityType === "pf" || /^\d{13}$/.test(cleanCode);
  const subtitle = cleanCode
    ? isPf
      ? `CNP ${cleanCode}`
      : `RO${cleanCode}`
    : isPf
      ? "Persoană Fizică"
      : t?.email || fallbackEmail || "";
  return { isPf, cleanCode, subtitle };
}


const LOGO_URL = "/gettsapp_logo_ver2.png";
const APP_NAME = "Smart Invoice";
const APP_SUBTITLE = "Refactura.ro";

interface NavItem {
  href: string;
  label: string;
  icon: React.ComponentType<{ className?: string; style?: React.CSSProperties }>;
  badge?: number;
  section?: string;
  subItems?: {
    href: string;
    label: string;
    icon: React.ComponentType<{ className?: string; style?: React.CSSProperties }>;
  }[];
}

const navItems: NavItem[] = [
  {
    href: "/dashboard",
    label: "Dashboard",
    icon: LayoutDashboard,
    section: "principal",
  },
  {
    href: "/facturi",
    label: "Facturi",
    icon: FileText,
    section: "facturare",
    subItems: [
      { href: "/facturi", label: "Evidență Facturi", icon: FileText },
      { href: "/facturi-emise-nou", label: "Facturi Emise", icon: FileOutput },
      { href: "/tarife-abonamente", label: "Tarife Abonamente", icon: Coins },
      { href: "/proforme-avize", label: "Proforme & Avize", icon: FileSignature },
      { href: "/automatizari-plati", label: "Recurente & Scadențar", icon: RefreshCcw },
      { href: "/facturi-externe", label: "Facturi Externe", icon: Globe },
      { href: "/lot-plati-si-inbox-extern?tab=imap", label: "Inbox Email Externe", icon: Mail },
      { href: "/inchidere-luna-spv?tab=watchdog", label: "Watchdog 5 Zile SPV", icon: ShieldCheck },
      { href: "/bonuri-deconturi", label: "Bonuri & Deconturi", icon: Receipt },
      { href: "/devize", label: "Devize de Lucrări", icon: FileText },
      { href: "/re-facturi", label: "Re-Facturi", icon: FileOutput },
      { href: "/arhiva-facturi", label: "Arhivă Facturi", icon: Archive },
      { href: "/jurnal-spv", label: "Jurnal SPV", icon: ShieldCheck },
      { href: "/evidenta-emailuri", label: "Evidență Emailuri", icon: Mail },
    ],
  },
  {
    href: "/extrase-cont",
    label: "Bancă & Extrase",
    icon: Landmark,
    section: "facturare",
    subItems: [
      { href: "/extrase-cont", label: "Extrase de Cont", icon: Landmark },
      { href: "/evidenta-banca", label: "Evidență Bancă", icon: Coins },
      { href: "/documente-lipsa-banca", label: "Facturi & Bonuri Lipsă", icon: AlertCircle },
      { href: "/casa-chitante", label: "Casă & Chitanțe", icon: Receipt },
      { href: "/lot-plati-si-inbox-extern", label: "Lot Plăți & Scut IBAN", icon: ShieldCheck },
      { href: "/automatizari-plati?tab=suppliers", label: "Plăți Furnizori", icon: Coins },
    ],
  },
  {
    href: "/spv",
    label: "SPV ANAF",
    icon: Inbox,
    section: "facturare",
  },
  {
    href: "/contracte",
    label: "Contracte & Documente",
    icon: FileSignature,
    section: "documente",
    subItems: [
      { href: "/contracte", label: "Bibliotecă Contracte", icon: FileSignature },
      { href: "/contracte/new", label: "Adaugă / Încarcă Document", icon: Plus },
    ],
  },
  {
    href: "/nir",
    label: "Gestiune",
    icon: PackageOpen,
    section: "gestiune",
    subItems: [
      { href: "/inventory", label: "Inventar (Stoc)", icon: Package },
      { href: "/multi-gestiune", label: "Multi-Gestiune & Transfer", icon: Box },
      { href: "/e-transport", label: "RO e-Transport (UIT)", icon: Truck },
      { href: "/nir", label: "NIR", icon: ClipboardCheck },
      { href: "/bonuri-consum", label: "Bonuri Consum", icon: PackageOpen },
      { href: "/devize?sec=gestiune", label: "Devize", icon: FileText },
      {
        href: "/devize/catalog",
        label: "Catalog Nomenclator",
        icon: PackageOpen,
      },
    ],
  },
  {
    href: "/inchidere-luna-spv",
    label: "Închidere Lună & Dosar",
    icon: ClipboardCheck,
    section: "analize",
  },
  {
    href: "/pnl-si-creante",
    label: "P&L Live & Creanțe",
    icon: TrendingUp,
    section: "analize",
  },
  {
    href: "/radar-tva-cashflow",
    label: "Radar TVA & Cash-Flow",
    icon: TrendingUp,
    section: "analize",
  },
  {
    href: "/risc-fiscal-parteneri",
    label: "Risc Fiscal ANAF",
    icon: ShieldCheck,
    section: "analize",
  },
  {
    href: "/rapoarte",
    label: "Rapoarte",
    icon: TrendingUp,
    section: "analize",
  },
  {
    href: "/curs-valutar",
    label: "Curs Valutar",
    icon: Coins,
    section: "analize",
  },
  { href: "/clienti", label: "Clienți", icon: Users, section: "gestiune" },
  { href: "/integrari", label: "Integrări", icon: Plug, section: "gestiune" },
  { href: "/saga", label: "SAGA", icon: Database, section: "gestiune" },
  { href: "/saga-sync", label: "Sincronizare SAGA", icon: RefreshCcw, section: "gestiune" },
  { href: "/setari?tab=accountant", label: "Portal Contabil", icon: ShieldCheck, section: "gestiune" },
  { href: "/api-keys", label: "API Keys", icon: Key, section: "gestiune" },
  {
    href: "/centre-cost",
    label: "Centre de Cost",
    icon: MapPin,
    section: "gestiune",
  },

  { href: "/setari", label: "Setări", icon: Settings, section: "cont" },
];

const adminNavItems: NavItem[] = [
  {
    href: "/super-admin",
    label: "Super Admin",
    icon: ShieldCheck,
    section: "admin",
  },
  { href: "/landing", label: "Landing Page", icon: Globe2, section: "admin" },
];

interface DashboardLayoutProps {
  children: React.ReactNode;
}

export default function DashboardLayout({ children }: DashboardLayoutProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [mobileTabBarHidden, setMobileTabBarHidden] = useState(false);
  const lastScrollTopRef = useRef(0);
  const mainScrollRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  const toggleFullscreen = () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  };
  const [location, setLocation] = useLocation();
  const searchString = useSearch();
  const { theme, toggleTheme } = useTheme();
  const { user, loading, logout } = useAuth();

  useEffect(() => {
    setMobileTabBarHidden(false);
    lastScrollTopRef.current = 0;
    if (typeof window !== "undefined") {
      const fullRoute = `${location}${searchString ? `?${searchString.replace(/^\?/, "")}` : ""}`;
      const prevRoute = (window as any).__lastInAppRoute;
      if (prevRoute && prevRoute !== fullRoute) {
        (window as any).__hasInAppHistory = true;
      }
      (window as any).__lastInAppRoute = fullRoute;
    }
  }, [location, searchString]);

  useEffect(() => {
    if (mobileOpen || notifOpen || userMenuOpen) {
      setMobileTabBarHidden(false);
    }
  }, [mobileOpen, notifOpen, userMenuOpen]);

  const handleMainScroll = (e: React.UIEvent<HTMLElement>) => {
    if (typeof window !== "undefined" && window.innerWidth >= 768) return;
    const el = e.currentTarget;
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    if (maxScroll <= 48) {
      if (mobileTabBarHidden) setMobileTabBarHidden(false);
      lastScrollTopRef.current = 0;
      return;
    }
    const currentTop = Math.min(Math.max(0, el.scrollTop), maxScroll);
    if (currentTop <= 20) {
      if (mobileTabBarHidden) setMobileTabBarHidden(false);
      lastScrollTopRef.current = currentTop;
      return;
    }
    if (mobileOpen || notifOpen || userMenuOpen) {
      lastScrollTopRef.current = currentTop;
      return;
    }
    const delta = currentTop - lastScrollTopRef.current;
    if (delta > 8 && currentTop > 36) {
      if (!mobileTabBarHidden) setMobileTabBarHidden(true);
      lastScrollTopRef.current = currentTop;
    } else if (delta < -6) {
      if (mobileTabBarHidden) setMobileTabBarHidden(false);
      lastScrollTopRef.current = currentTop;
    }
  };

  const pwaBottomProbeRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const isStandalone =
      Boolean((window.navigator as any).standalone) ||
      Boolean(window.matchMedia?.("(display-mode: standalone)").matches) ||
      Boolean(window.matchMedia?.("(display-mode: fullscreen)").matches);

    if (!isStandalone || window.innerWidth >= 768) {
      document.documentElement.classList.remove("ios-standalone");
      document.documentElement.style.setProperty("--ios-pwa-chin-fix", "0px");
      return;
    }

    if ((window.navigator as any).standalone) {
      document.documentElement.classList.add("ios-standalone");
    }

    const calibrateStandaloneBottom = () => {
      if (window.innerWidth >= 768) {
        document.documentElement.style.setProperty("--ios-pwa-chin-fix", "0px");
        return;
      }
      const activeEl = document.activeElement;
      const isEditableFocused =
        activeEl instanceof HTMLInputElement ||
        activeEl instanceof HTMLTextAreaElement ||
        activeEl instanceof HTMLSelectElement ||
        Boolean((activeEl as HTMLElement | null)?.isContentEditable);
      if (isEditableFocused) return;

      const isPortrait = window.innerHeight >= window.innerWidth;
      const physScreenH = isPortrait
        ? Math.max(window.screen.height, window.screen.width)
        : Math.min(window.screen.height, window.screen.width);

      const probeEl = pwaBottomProbeRef.current;
      const fixedBottomY = probeEl
        ? probeEl.getBoundingClientRect().bottom
        : window.innerHeight;

      const gap = Math.round(physScreenH - fixedBottomY);
      if (gap >= 16 && gap <= 95) {
        document.documentElement.style.setProperty("--ios-pwa-chin-fix", `${gap}px`);
      } else if (gap >= -4 && gap < 16) {
        document.documentElement.style.setProperty("--ios-pwa-chin-fix", "0px");
      }
    };

    calibrateStandaloneBottom();
    const t1 = window.setTimeout(calibrateStandaloneBottom, 80);
    const t2 = window.setTimeout(calibrateStandaloneBottom, 300);

    const onFocusOut = () => {
      window.scrollTo(0, 0);
      window.setTimeout(calibrateStandaloneBottom, 160);
    };

    window.addEventListener("resize", calibrateStandaloneBottom);
    window.addEventListener("orientationchange", calibrateStandaloneBottom);
    window.visualViewport?.addEventListener("resize", calibrateStandaloneBottom);
    window.addEventListener("focusout", onFocusOut);

    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      window.removeEventListener("resize", calibrateStandaloneBottom);
      window.removeEventListener("orientationchange", calibrateStandaloneBottom);
      window.visualViewport?.removeEventListener("resize", calibrateStandaloneBottom);
      window.removeEventListener("focusout", onFocusOut);
    };
  }, []);

  const { data: currentTenant } = trpc.tenants.current.useQuery(undefined, {
    enabled: !!user,
  });

  const { data: entityPair } = trpc.tenants.getEntityPair.useQuery(undefined, {
    enabled: !!user,
  });

  const targetSwitchTypeRef = useRef<"pj" | "pf" | null>(null);

  const applyTenantSessionAndReload = (
    token?: string,
    successMsg?: string,
    targetTenantId?: number,
    targetType?: "pj" | "pf" | null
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
    if (window.location.pathname === "/setari" && targetType) {
      window.location.href = targetType === "pf" ? "/setari?tab=pf" : "/setari?tab=company";
      return;
    }
    window.location.reload();
  };

  const switchTenantMutation = trpc.tenants.switchTenant.useMutation({
    onSuccess: (data) => {
      const targetType = targetSwitchTypeRef.current;
      targetSwitchTypeRef.current = null;
      applyTenantSessionAndReload(
        data?.token,
        "Profilul activ a fost schimbat.",
        data?.tenantId,
        targetType
      );
    },
    onError: (err: any) => {
      targetSwitchTypeRef.current = null;
      toast.error(err?.message || "Eroare la schimbarea profilului.");
    },
  });

  const {
    data: pinStatus,
    isLoading: isPinStatusLoading,
    isFetched: isPinStatusFetched,
  } = trpc.tenants.getPinStatus.useQuery(undefined, {
    enabled: !!user,
  });

  const effectiveTenantId =
    pinStatus?.tenantId || (user as any)?.tenantId || currentTenant?.id || 1;
  const effectiveAccountId = Number(
    (user as any)?.accountId || (user as any)?.id || 0
  );
  const userPasskeyCount = Number((user as any)?.passkeyCount || 0);
  const biometricAppLockEnabled = Boolean(
    (user as any)?.biometricAppLockEnabled
  );
  const biometricAppLockScope: "mobile_pwa" | "all" =
    (user as any)?.biometricAppLockScope === "all" ? "all" : "mobile_pwa";
  const biometricReLockSeconds = Number.isFinite(
    Number((user as any)?.biometricReLockSeconds)
  )
    ? Number((user as any)?.biometricReLockSeconds)
    : 15;

  const webAuthnAvailableOnDevice = useMemo(() => isWebAuthnSupported(), []);
  const isMobileOrPwaDevice = useMemo(
    () => isMobileOrTabletOrStandalonePwa(),
    []
  );

  const [isBioUnlocked, setIsBioUnlocked] = useState<boolean>(() =>
    isBiometricSessionUnlocked(effectiveAccountId)
  );
  const [isBioForceLocked, setIsBioForceLocked] = useState<boolean>(() =>
    isBiometricSessionForceLocked(effectiveAccountId)
  );
  const filePickerExemptUntilRef = useRef<number>(0);

  useEffect(() => {
    const syncBioState = () => {
      setIsBioUnlocked(isBiometricSessionUnlocked(effectiveAccountId));
      setIsBioForceLocked(isBiometricSessionForceLocked(effectiveAccountId));
    };
    syncBioState();
    window.addEventListener(BIOMETRIC_LOCK_EVENT, syncBioState);
    return () => window.removeEventListener(BIOMETRIC_LOCK_EVENT, syncBioState);
  }, [effectiveAccountId]);

  const isBiometricGateActiveOnDevice = Boolean(
    user &&
      effectiveAccountId > 0 &&
      userPasskeyCount > 0 &&
      webAuthnAvailableOnDevice &&
      (isBioForceLocked ||
        (biometricAppLockEnabled &&
          (biometricAppLockScope === "all" || isMobileOrPwaDevice)))
  );

  // Exempt iOS Camera / File picker sheets from triggering false background biometric re-locks
  useEffect(() => {
    if (!isBiometricGateActiveOnDevice) return;

    const onCaptureClick = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      const inputEl =
        target.tagName === "INPUT"
          ? (target as HTMLInputElement)
          : (target.closest?.("label")?.control as HTMLInputElement | null);
      if (inputEl && inputEl.tagName === "INPUT" && inputEl.type === "file") {
        filePickerExemptUntilRef.current = Date.now() + 120_000;
      }
    };

    const onFileChange = (ev: Event) => {
      const target = ev.target as HTMLInputElement | null;
      if (target && target.tagName === "INPUT" && target.type === "file") {
        window.setTimeout(() => {
          filePickerExemptUntilRef.current = 0;
        }, 3000);
      }
    };

    document.addEventListener("click", onCaptureClick, true);
    document.addEventListener("change", onFileChange, true);
    return () => {
      document.removeEventListener("click", onCaptureClick, true);
      document.removeEventListener("change", onFileChange, true);
    };
  }, [isBiometricGateActiveOnDevice]);

  // Re-lock Face ID / Touch ID when returning from background on iPhone / PWA after threshold
  useEffect(() => {
    if (!isBiometricGateActiveOnDevice || !effectiveAccountId) return;
    const hiddenKey = `smart_invoice_bio_hidden_at_${effectiveAccountId}`;

    const recordHidden = () => {
      if (Date.now() < filePickerExemptUntilRef.current) return;
      try {
        sessionStorage.setItem(hiddenKey, String(Date.now()));
      } catch {}
    };

    const checkReturnedFromBackground = () => {
      if (Date.now() < filePickerExemptUntilRef.current) {
        filePickerExemptUntilRef.current = 0;
        try {
          sessionStorage.removeItem(hiddenKey);
        } catch {}
        return;
      }
      try {
        const raw = sessionStorage.getItem(hiddenKey);
        if (!raw) return;
        sessionStorage.removeItem(hiddenKey);
        const hiddenAt = parseInt(raw, 10);
        if (!Number.isFinite(hiddenAt)) return;
        const elapsedMs = Date.now() - hiddenAt;
        if (
          isBiometricSessionUnlocked(effectiveAccountId) &&
          elapsedMs >= biometricReLockSeconds * 1000
        ) {
          lockBiometricSessionNow(effectiveAccountId, false);
        }
      } catch {}
    };

    const onVisChange = () => {
      if (document.visibilityState === "hidden") {
        recordHidden();
      } else if (document.visibilityState === "visible") {
        checkReturnedFromBackground();
      }
    };

    document.addEventListener("visibilitychange", onVisChange);
    window.addEventListener("pagehide", recordHidden);
    window.addEventListener("pageshow", checkReturnedFromBackground);
    return () => {
      document.removeEventListener("visibilitychange", onVisChange);
      window.removeEventListener("pagehide", recordHidden);
      window.removeEventListener("pageshow", checkReturnedFromBackground);
    };
  }, [
    isBiometricGateActiveOnDevice,
    effectiveAccountId,
    biometricReLockSeconds,
  ]);

  const checkIsUnlocked = (tId: string | number) => {
    try {
      return (
        sessionStorage.getItem("smart_invoice_pin_session_unlocked") === String(tId) ||
        sessionStorage.getItem(`smart_invoice_unlocked_pin_${tId}`) === "true"
      );
    } catch {
      return false;
    }
  };

  const [isPinUnlocked, setIsPinUnlocked] = useState<boolean>(() => {
    const tid = (user as any)?.tenantId || 1;
    return checkIsUnlocked(tid);
  });

  useEffect(() => {
    if (effectiveTenantId) {
      setIsPinUnlocked(checkIsUnlocked(effectiveTenantId));
    }
  }, [effectiveTenantId]);

  const canManualLock = Boolean(
    pinStatus?.pinEnabled || (userPasskeyCount > 0 && webAuthnAvailableOnDevice)
  );

  const handleLockScreen = (customToastMsg?: string) => {
    try {
      sessionStorage.removeItem("smart_invoice_pin_session_unlocked");
      if (effectiveTenantId) {
        sessionStorage.removeItem(`smart_invoice_unlocked_pin_${effectiveTenantId}`);
      }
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
    if (pinStatus?.pinEnabled) {
      setIsPinUnlocked(false);
    }
    if (
      effectiveAccountId > 0 &&
      userPasskeyCount > 0 &&
      webAuthnAvailableOnDevice
    ) {
      lockBiometricSessionNow(effectiveAccountId, true);
    }
    if (customToastMsg) {
      toast.info(customToastMsg);
    } else if (userPasskeyCount > 0 && webAuthnAvailableOnDevice) {
      toast.info("Ecranul a fost blocat biometric.");
    } else {
      toast.info("Ecranul a fost blocat cu PIN.");
    }
  };

  // Scurtătură tastatură pentru blocare ecran (Ctrl+L sau Cmd+Alt+L / Cmd+Shift+L)
  useEffect(() => {
    const isCurrentlyUnlocked =
      (pinStatus?.pinEnabled && isPinUnlocked) ||
      (userPasskeyCount > 0 && webAuthnAvailableOnDevice && !isBioForceLocked);
    if (!canManualLock || !isCurrentlyUnlocked) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const isLockCombo =
        (e.ctrlKey && e.key.toLowerCase() === "l") ||
        (e.metaKey && (e.altKey || e.shiftKey) && e.key.toLowerCase() === "l") ||
        (e.ctrlKey && e.altKey && e.key.toLowerCase() === "l");

      if (isLockCombo) {
        e.preventDefault();
        e.stopPropagation();
        handleLockScreen();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    canManualLock,
    pinStatus?.pinEnabled,
    isPinUnlocked,
    userPasskeyCount,
    webAuthnAvailableOnDevice,
    isBioForceLocked,
    effectiveTenantId,
    effectiveAccountId,
  ]);

  // Auto-blocare automată după 10 minute de inactivitate (600.000 ms) pentru PIN și/sau Face ID / Touch ID
  useEffect(() => {
    const hasActivePinSession = Boolean(pinStatus?.pinEnabled && isPinUnlocked);
    const hasActiveBioSession = Boolean(
      isBiometricGateActiveOnDevice && isBioUnlocked
    );
    if (!hasActivePinSession && !hasActiveBioSession) return;

    const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000; // 10 minute
    const activityKey = `smart_invoice_last_act_${effectiveTenantId}`;

    const recordActivity = () => {
      try {
        localStorage.setItem(activityKey, String(Date.now()));
      } catch {}
    };

    // Marcăm activitatea inițială la intrare
    recordActivity();

    // Throttling la 3 secunde pentru înregistrarea mișcărilor/tastării
    let throttleTimer: NodeJS.Timeout | null = null;
    const onUserActivity = () => {
      if (!throttleTimer) {
        throttleTimer = setTimeout(() => {
          throttleTimer = null;
          recordActivity();
        }, 3000);
      }
    };

    const activityEvents = [
      "mousedown",
      "mousemove",
      "keydown",
      "scroll",
      "touchstart",
      "click",
    ];

    activityEvents.forEach(evt => {
      window.addEventListener(evt, onUserActivity, { passive: true });
    });

    const checkInactivity = () => {
      try {
        const lastActStr = localStorage.getItem(activityKey);
        const lastAct = lastActStr ? parseInt(lastActStr, 10) : Date.now();
        if (Date.now() - lastAct >= INACTIVITY_TIMEOUT_MS) {
          handleLockScreen("Ecranul a fost blocat automat după 10 minute de inactivitate.");
        }
      } catch {}
    };

    // Verificare periodică la fiecare 10 secunde
    const intervalId = setInterval(checkInactivity, 10000);

    // Verificare imediată la revenire în tab sau trezire din sleep
    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === "visible") {
        checkInactivity();
      }
    };

    // Sincronizare între tab-uri dacă ecranul a fost blocat în alt tab
    const handleStorageChange = (e: StorageEvent) => {
      if (e.key === "smart_invoice_pin_session_unlocked" && !e.newValue) {
        setIsPinUnlocked(false);
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityOrFocus);
    window.addEventListener("focus", handleVisibilityOrFocus);
    window.addEventListener("storage", handleStorageChange);

    return () => {
      if (throttleTimer) clearTimeout(throttleTimer);
      clearInterval(intervalId);
      activityEvents.forEach(evt => {
        window.removeEventListener(evt, onUserActivity);
      });
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
      window.removeEventListener("focus", handleVisibilityOrFocus);
      window.removeEventListener("storage", handleStorageChange);
    };
  }, [
    pinStatus?.pinEnabled,
    isPinUnlocked,
    isBiometricGateActiveOnDevice,
    isBioUnlocked,
    effectiveTenantId,
    effectiveAccountId,
  ]);

  const parsedTenantSettings = useMemo(() => {
    if (!currentTenant?.settings) return null;
    try {
      return typeof currentTenant.settings === "string"
        ? JSON.parse(currentTenant.settings)
        : currentTenant.settings;
    } catch {
      return null;
    }
  }, [currentTenant?.settings]);

  const themeColor =
    parsedTenantSettings?.themeColor ||
    localStorage.getItem("tenant-theme-color") ||
    "#16a34a";

  useEffect(() => {
    if (themeColor) {
      document.documentElement.style.setProperty("--primary", themeColor);
      document.documentElement.style.setProperty("--sidebar-primary", themeColor);
      document.documentElement.style.setProperty("--color-primary", themeColor);
      document.documentElement.style.setProperty("--tenant-theme-color", themeColor);
      localStorage.setItem("tenant-theme-color", themeColor);
    }
  }, [themeColor]);

  const companyLogo = parsedTenantSettings?.logoBase64 || (user as any)?.tenantLogo || "";
  const companyName = (user as any)?.tenantName || currentTenant?.name || user?.name || "Companie";
  const activeProfileMeta = useMemo(() => {
    const meta = getTenantDisplayMeta(
      currentTenant || {
        cui: (user as any)?.tenantCUI,
        settings: (user as any)?.tenantEntityType
          ? { entityType: (user as any).tenantEntityType }
          : null,
        email: user?.email,
      },
      user?.email || ""
    );
    const isPf =
      meta.isPf || (user as any)?.tenantEntityType === "pf";
    const subtitle = meta.cleanCode
      ? isPf
        ? `CNP ${meta.cleanCode}`
        : `RO${meta.cleanCode}`
      : isPf
        ? "Persoană Fizică"
        : user?.email || "";
    return { ...meta, isPf, subtitle };
  }, [currentTenant, user]);
  const [logoError, setLogoError] = useState(false);

  useEffect(() => {
    setLogoError(false);
  }, [companyLogo]);

  const trpcUtils = trpc.useUtils();

  const [sessionUnreadBankIds, setSessionUnreadBankIds] = useState<Set<number>>(
    () => new Set()
  );
  const [sessionUnreadSmartIds, setSessionUnreadSmartIds] = useState<
    Set<number>
  >(() => new Set());

  const userTeamRole = (user as any)?.teamRole as string | undefined;
  const canViewBanking = (user as any)?.teamPermissions
    ? Boolean((user as any).teamPermissions.canViewBankingAndBalances)
    : userTeamRole !== "facturare" && userTeamRole !== "gestiune";

  const visibleNavItems = useMemo(() => {
    if (canViewBanking) return navItems;
    const restrictedHrefs = new Set([
      "/extrase-cont",
      "/evidenta-banca",
      "/documente-lipsa-banca",
      "/pnl-si-creante",
      "/radar-tva-cashflow",
      "/lot-plati-si-inbox-extern",
      "/lot-plati-si-inbox-extern?tab=imap",
    ]);
    return navItems
      .filter((item) => !restrictedHrefs.has(item.href))
      .map((item) =>
        item.subItems
          ? {
              ...item,
              subItems: item.subItems.filter(
                (sub) => !restrictedHrefs.has(sub.href)
              ),
            }
          : item
      );
  }, [canViewBanking]);

  const isCurrentRouteRestrictedByTeamRole =
    !canViewBanking &&
    (location.startsWith("/extrase-cont") ||
      location.startsWith("/evidenta-banca") ||
      location.startsWith("/documente-lipsa-banca") ||
      location.startsWith("/pnl-si-creante") ||
      location.startsWith("/radar-tva-cashflow") ||
      location.startsWith("/lot-plati-si-inbox-extern"));

  const isSessionCurrentlyLocked =
    (isBiometricGateActiveOnDevice && !isBioUnlocked) ||
    Boolean(
      pinStatus?.pinEnabled &&
        !isPinUnlocked &&
        !(user?.role === "superadmin" && effectiveTenantId !== 1)
    );

  const obNotifsQuery = trpc.openBanking.listNotifications.useQuery(undefined, {
    enabled: !!user && canViewBanking && !isSessionCurrentlyLocked,
    refetchOnWindowFocus: true,
    refetchInterval: 60 * 1000,
  });
  const bankNotifs = obNotifsQuery.data?.items || [];
  const unreadBankNotifCount = Number(obNotifsQuery.data?.unreadCount || 0);

  const [notifStatementModal, setNotifStatementModal] = useState<{
    notifId: number;
    statementId: number;
    highlightTransactionIds: number[];
    pendingBalanceNotice: PendingBalanceNoticeMeta | null;
  } | null>(null);
  const [notifPdfPreview, setNotifPdfPreview] = useState<{
    isOpen: boolean;
    title: string;
    pdfUrl: string | null;
    filename?: string;
  }>({
    isOpen: false,
    title: "",
    pdfUrl: null,
  });

  // Automatically promote pending notification modal to exact highlighted row(s) as soon as sync resolves it
  useEffect(() => {
    if (!notifStatementModal || !bankNotifs.length) return;
    const found: any = bankNotifs.find(
      (it: any) => Number(it.id) === notifStatementModal.notifId
    );
    if (!found) return;
    const txIds: number[] = Array.isArray(found.transactionIds)
      ? found.transactionIds
      : found.transactionId
        ? [Number(found.transactionId)]
        : [];
    if (
      found.statementId &&
      txIds.length > 0 &&
      (notifStatementModal.pendingBalanceNotice !== null ||
        notifStatementModal.statementId !== Number(found.statementId) ||
        notifStatementModal.highlightTransactionIds.join(",") !==
          txIds.join(","))
    ) {
      setNotifStatementModal({
        notifId: notifStatementModal.notifId,
        statementId: Number(found.statementId),
        highlightTransactionIds: txIds,
        pendingBalanceNotice: null,
      });
    }
  }, [bankNotifs, notifStatementModal]);

  const smartAlertsQuery = trpc.smartAlerts.listSmartAlerts.useQuery(undefined, {
    enabled: !!user && !isSessionCurrentlyLocked,
    refetchOnWindowFocus: true,
    refetchInterval: 2 * 60 * 1000,
  });
  const smartAlerts = smartAlertsQuery.data?.items || [];
  const unreadSmartAlertCount = Number(smartAlertsQuery.data?.unreadCount || 0);
  const criticalSmartAlertCount = Number(
    smartAlertsQuery.data?.criticalUnreadCount || 0
  );

  const markSmartAlertsReadMutation =
    trpc.smartAlerts.markSmartAlertsRead.useMutation({
      onMutate: (vars) => {
        trpcUtils.smartAlerts.listSmartAlerts.setData(undefined, (old: any) => {
          if (!old) return old;
          const markAll = !vars?.id;
          const nextItems = (old.items || []).map((it: any) =>
            markAll || Number(it.id) === Number(vars?.id)
              ? { ...it, isRead: true }
              : it
          );
          const nextUnread = nextItems.filter((it: any) => !it.isRead).length;
          const nextCrit = nextItems.filter(
            (it: any) => !it.isRead && it.severity === "critical"
          ).length;
          return {
            ...old,
            items: nextItems,
            alerts: nextItems,
            unreadCount: nextUnread,
            criticalUnreadCount: nextCrit,
          };
        });
      },
      onSettled: () => {
        trpcUtils.smartAlerts.listSmartAlerts.invalidate();
      },
    });

  const markBankNotifReadMutation =
    trpc.openBanking.markNotificationsRead.useMutation({
      onMutate: (vars) => {
        trpcUtils.openBanking.listNotifications.setData(
          undefined,
          (old: any) => {
            if (!old) return old;
            const markAll = !vars?.id;
            const nextItems = (old.items || []).map((it: any) =>
              markAll || Number(it.id) === Number(vars?.id)
                ? { ...it, isRead: true }
                : it
            );
            const nextUnread = nextItems.filter((it: any) => !it.isRead).length;
            return {
              ...old,
              items: nextItems,
              unreadCount: nextUnread,
            };
          }
        );
      },
      onSettled: () => {
        trpcUtils.openBanking.listNotifications.invalidate();
      },
    });

  const totalAlertCount = unreadBankNotifCount + unreadSmartAlertCount;

  const handleNotifOpenChange = (open: boolean) => {
    setNotifOpen(open);
    if (open) {
      const unreadBank = bankNotifs
        .filter((n: any) => !n.isRead)
        .map((n: any) => Number(n.id));
      const unreadSmart = smartAlerts
        .filter((a: any) => !a.isRead)
        .map((a: any) => Number(a.id));

      setSessionUnreadBankIds(new Set(unreadBank));
      setSessionUnreadSmartIds(new Set(unreadSmart));

      if (unreadBank.length > 0 || unreadBankNotifCount > 0) {
        markBankNotifReadMutation.mutate();
      }
      if (unreadSmart.length > 0 || unreadSmartAlertCount > 0) {
        markSmartAlertsReadMutation.mutate({});
      }
    } else {
      setSessionUnreadBankIds(new Set());
      setSessionUnreadSmartIds(new Set());
    }
  };

  // Sincronizare automată orară din sesiunea activă a utilizatorului (08:00–20:59, canal PSU-IP nelimitat PSD2)
  const canAutoSyncOb =
    !!user &&
    canViewBanking &&
    (user as any)?.role !== "viewer" &&
    isPinStatusFetched &&
    !isSessionCurrentlyLocked;
  const obAutoStatusQuery = trpc.openBanking.getStatus.useQuery(undefined, {
    enabled: canAutoSyncOb,
    staleTime: 60 * 1000,
    refetchOnWindowFocus: true,
    refetchInterval: 5 * 60 * 1000,
  });
  const silentObSyncMutation = trpc.openBanking.syncNow.useMutation({
    onSuccess: async () => {
      await Promise.all([
        trpcUtils.bankStatements.accountBalances.invalidate(),
        trpcUtils.bankStatements.list.invalidate(),
        trpcUtils.bankStatements.listTransactions.invalidate(),
        trpcUtils.openBanking.getStatus.invalidate(),
        trpcUtils.openBanking.listNotifications.invalidate(),
        trpcUtils.emittedInvoice.list.invalidate(),
        trpcUtils.invoiceArchive.list.invalidate(),
      ]);
    },
    onError: () => {
      // Silențios în auto-sync de sesiune; erorile explicite se afișează doar la click manual pe Refresh
    },
  });

  useEffect(() => {
    if (!canAutoSyncOb || !obAutoStatusQuery.data?.autoSyncEnabled) return;
    const activeConns = (obAutoStatusQuery.data.connections || []).filter(
      (c: any) => c.status === "active"
    );
    if (activeConns.length === 0) return;

    const maybeTriggerActivePsuSync = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      if (silentObSyncMutation.isPending) return;

      const roHourStr = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Europe/Bucharest",
        hour: "2-digit",
        hour12: false,
      }).format(new Date());
      const roHour = parseInt(roHourStr, 10);
      if (!Number.isFinite(roHour) || roHour < 8 || roHour > 20) return;

      const FIFTY_FIVE_MIN_MS = 55 * 60 * 1000;
      const needsSync = activeConns.some((c: any) => {
        if (!c.lastSyncedAt) return true;
        const ts = new Date(c.lastSyncedAt).getTime();
        return !Number.isFinite(ts) || Date.now() - ts >= FIFTY_FIVE_MIN_MS;
      });
      if (!needsSync) return;

      const lockKey = `ob_active_psu_sync_lock_${effectiveTenantId || 0}`;
      const lastAttempt = Number(localStorage.getItem(lockKey) || 0);
      if (Date.now() - lastAttempt < 3 * 60 * 1000) return;
      localStorage.setItem(lockKey, String(Date.now()));

      silentObSyncMutation.mutate({ daysBack: 30 });
    };

    maybeTriggerActivePsuSync();
    const intervalId = window.setInterval(maybeTriggerActivePsuSync, 60 * 1000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") maybeTriggerActivePsuSync();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [
    canAutoSyncOb,
    effectiveTenantId,
    obAutoStatusQuery.data,
    silentObSyncMutation.isPending,
  ]);

  // Redirect direct la login dacă nu e autentificat
  useEffect(() => {
    if (!loading && !user) {
      localStorage.removeItem("authToken");
      setLocation("/login");
    }
  }, [loading, user, setLocation]);

  // Loading auth state SAU așteptăm răspunsul getPinStatus de la server
  // Până când getPinStatus este complet încărcat, blocăm randarea oricăror date (FAIL-CLOSED)
  if (loading || (!!user && !isPinStatusFetched)) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-slate-50 dark:bg-slate-950">
        <div className="animate-spin w-8 h-8 border-4 border-slate-200 dark:border-slate-700 border-t-blue-600 rounded-full" />
      </div>
    );
  }

  if (!user) {
    return null;
  }

  const isUnlockedCurrent = checkIsUnlocked(effectiveTenantId);

  const shouldBlockWithBiometric =
    isBiometricGateActiveOnDevice &&
    (!isBioUnlocked || !isBiometricSessionUnlocked(effectiveAccountId));

  // Superadmin nu este blocat de PIN-ul unui client dacă vizitează o altă firmă
  const shouldBlockWithPin =
    pinStatus?.pinEnabled &&
    (!isPinUnlocked || !isUnlockedCurrent) &&
    !(user?.role === "superadmin" && effectiveTenantId !== 1);

  if (shouldBlockWithBiometric) {
    return (
      <BiometricAppLockScreen
        accountId={effectiveAccountId}
        userEmail={user?.email || ""}
        companyName={pinStatus?.companyName || companyName}
        companySubtitle={activeProfileMeta.subtitle}
        companyLogo={pinStatus?.logoUrl || companyLogo}
        logoHasBackground={Boolean(
          pinStatus?.logoHasBackground ?? parsedTenantSettings?.logoHasBackground
        )}
        logoBgColor={
          pinStatus?.logoBgColor ||
          parsedTenantSettings?.logoBgColor ||
          undefined
        }
        isPf={activeProfileMeta.isPf}
        themeColor={pinStatus?.themeColor || themeColor}
        pinEnabled={Boolean(pinStatus?.pinEnabled)}
        onUnlocked={() => {
          markBiometricSessionUnlocked(effectiveAccountId);
          setIsBioUnlocked(true);
          setIsBioForceLocked(false);
          try {
            localStorage.setItem(
              `smart_invoice_last_act_${effectiveTenantId}`,
              String(Date.now())
            );
            if (pinStatus?.pinEnabled) {
              sessionStorage.setItem(
                "smart_invoice_pin_session_unlocked",
                String(effectiveTenantId)
              );
              sessionStorage.setItem(
                `smart_invoice_unlocked_pin_${effectiveTenantId}`,
                "true"
              );
              setIsPinUnlocked(true);
            }
          } catch {}
        }}
        onUseCompanyPin={
          pinStatus?.pinEnabled
            ? () => {
                markBiometricSessionUnlocked(effectiveAccountId);
                setIsBioUnlocked(true);
                setIsBioForceLocked(false);
                setIsPinUnlocked(false);
              }
            : undefined
        }
        onLogout={logout}
      />
    );
  }

  if (shouldBlockWithPin) {
    return (
      <CompanyPinLockModal
        companyName={pinStatus.companyName || companyName}
        companyLogo={pinStatus.logoUrl || companyLogo}
        logoBgColor={
          pinStatus?.logoBgColor ||
          parsedTenantSettings?.logoBgColor ||
          (pinStatus?.logoHasBackground || parsedTenantSettings?.logoHasBackground ? "#0f172a" : undefined)
        }
        logoHasBackground={Boolean(pinStatus?.logoHasBackground ?? parsedTenantSettings?.logoHasBackground)}
        themeColor={pinStatus?.themeColor || themeColor}
        userFullName={pinStatus?.userFullName || user?.name || ""}
        userPhone={pinStatus?.userPhone || user?.phone || parsedTenantSettings?.phone || ""}
        userRole={pinStatus?.userRole || (user?.role === "admin" ? "Administrator" : "Manager / Utilizator")}
        defaultExplanation={pinStatus?.defaultExplanation}
        tenantId={effectiveTenantId}
        isSuperadmin={user?.role === "superadmin"}
        onUnlocked={() => {
          try {
            sessionStorage.setItem("smart_invoice_pin_session_unlocked", String(effectiveTenantId));
            sessionStorage.setItem(`smart_invoice_unlocked_pin_${effectiveTenantId}`, "true");
            localStorage.setItem(`smart_invoice_last_act_${effectiveTenantId}`, String(Date.now()));
          } catch {}
          setIsPinUnlocked(true);
        }}
      />
    );
  }

  const cleanSearch = searchString.replace(/^\?/, "");
  const activeTabParam = new URLSearchParams(cleanSearch).get("tab");

  const isSubItemActive = (subHref: string) => {
    if (subHref === "/facturi") {
      return (
        location === "/facturi" ||
        location === "/facturi-primite" ||
        location.startsWith("/facturi/") ||
        location.startsWith("/factura/") ||
        location.startsWith("/facturi-primite/")
      );
    }
    if (subHref === "/facturi-emise-nou") {
      return (
        location === "/facturi-emise-nou" ||
        location.startsWith("/facturi-emise-nou/") ||
        location.startsWith("/facturi-emise/")
      );
    }
    if (subHref === "/re-facturi") {
      return (
        location === "/re-facturi" ||
        location.startsWith("/re-facturi/") ||
        location.startsWith("/re-facturare/") ||
        location === "/re-factura"
      );
    }
    if (subHref === "/bonuri-consum") {
      return location === "/bonuri-consum" || location.startsWith("/bonuri-consum/");
    }
    if (subHref === "/devize?sec=gestiune") {
      return (
        (location === "/devize" ||
          (location.startsWith("/devize/") && location !== "/devize/catalog")) &&
        new URLSearchParams(cleanSearch).get("sec") === "gestiune"
      );
    }
    if (subHref === "/devize") {
      return (
        (location === "/devize" ||
          (location.startsWith("/devize/") && location !== "/devize/catalog")) &&
        new URLSearchParams(cleanSearch).get("sec") !== "gestiune"
      );
    }
    if (subHref === "/devize/catalog") {
      return location === "/devize/catalog" || location.startsWith("/devize/catalog/");
    }
    if (subHref === "/contracte") {
      return (
        location === "/contracte" ||
        (location.startsWith("/contracte/") && location !== "/contracte/new")
      );
    }
    if (subHref === "/nir") {
      return location === "/nir" || location.startsWith("/nir/");
    }
    if (subHref.includes("?")) {
      const [basePath, qs] = subHref.split("?");
      if (location !== basePath) return false;
      const targetParams = new URLSearchParams(qs);
      const currentParams = new URLSearchParams(cleanSearch);
      return Array.from(targetParams.entries()).every(
        ([k, v]) => currentParams.get(k) === v
      );
    }
    if (subHref === "/lot-plati-si-inbox-extern") {
      return (
        location === "/lot-plati-si-inbox-extern" && activeTabParam !== "imap"
      );
    }
    return location === subHref || location.startsWith(subHref + "/");
  };

  const isActive = (href: string) => {
    if (href.includes("?")) {
      const [basePath, qs] = href.split("?");
      if (location !== basePath) return false;
      const targetParams = new URLSearchParams(qs);
      const currentParams = new URLSearchParams(cleanSearch);
      return Array.from(targetParams.entries()).every(
        ([k, v]) => currentParams.get(k) === v
      );
    }
    if (href === "/inchidere-luna-spv") {
      return (
        location === "/inchidere-luna-spv" && activeTabParam !== "watchdog"
      );
    }
    if (href === "/setari") {
      return location === "/setari" && activeTabParam !== "accountant";
    }
    if (href === "/dashboard") return location === "/dashboard";
    if (href === "/devize") {
      return (
        location === "/devize" ||
        (location.startsWith("/devize/") && location !== "/devize/catalog")
      );
    }
    return location === href || location.startsWith(href + "/");
  };

  const SidebarContent = () => (
    <div className="flex flex-col h-full min-h-0 overflow-hidden">
      <style>{`.apple-sidebar-nav::-webkit-scrollbar{display:none!important;width:0!important;height:0!important;background:transparent!important}`}</style>
      {/* Nav */}
      <nav
        style={{ scrollbarWidth: "none", msOverflowStyle: "none" }}
        className="apple-sidebar-nav no-scrollbar flex-1 py-3 px-2.5 space-y-0.5 overflow-y-auto overflow-x-hidden"
      >
        {visibleNavItems.map(item => {
          const Icon = item.icon;
          const active = isActive(item.href);
          const hasExpandedSubs =
            !collapsed &&
            item.subItems &&
            item.subItems.some(s => isSubItemActive(s.href));
          return (
            <div key={item.href}>
              <Link href={item.href} onClick={() => setMobileOpen(false)}>
                <div
                  style={
                    active && !item.subItems
                      ? { backgroundColor: themeColor }
                      : undefined
                  }
                  className={cn(
                    "flex items-center gap-2.5 px-3.5 py-2 rounded-full text-[13.5px] leading-snug transition-all duration-150 cursor-pointer group",
                    active && !item.subItems
                      ? "apple-sidebar-active text-white font-semibold"
                      : (active || hasExpandedSubs) && item.subItems
                        ? "apple-sidebar-group-open text-[#1d1d1f] dark:text-white font-semibold"
                        : "text-[#3a3a3c] font-medium hover:text-[#1d1d1f] hover:bg-black/[0.04] dark:text-[#ebebf5]/80 dark:hover:text-white dark:hover:bg-white/[0.06]",
                    collapsed && "justify-center px-2"
                  )}
                >
                  <Icon
                    style={active && !item.subItems ? undefined : (active || hasExpandedSubs) && item.subItems ? { color: themeColor } : undefined}
                    className={cn(
                      "w-4 h-4 flex-shrink-0 transition-colors",
                      active && !item.subItems
                        ? "text-white"
                        : (active || hasExpandedSubs) && item.subItems
                          ? ""
                          : "text-[#636366] dark:text-[#98989d] group-hover:text-[#1d1d1f] dark:group-hover:text-white"
                    )}
                  />
                  {!collapsed && (
                    <span className="flex-1 truncate">{item.label}</span>
                  )}
                </div>
              </Link>
              {/* Sub-items indentat */}
              {!collapsed && item.subItems && (active || hasExpandedSubs) && (
                <div className="ml-[21px] mt-0.5 mb-1 pl-2.5 border-l border-black/[0.07] dark:border-white/[0.08] space-y-0.5 py-0.5">
                  {item.subItems.map(sub => {
                    const SubIcon = sub.icon;
                    const subActive = isSubItemActive(sub.href);
                    return (
                      <Link
                        key={sub.href}
                        href={sub.href}
                        onClick={() => setMobileOpen(false)}
                      >
                        <div
                          style={
                            subActive
                              ? { backgroundColor: themeColor }
                              : undefined
                          }
                          className={cn(
                            "flex items-center gap-2 px-3 py-1.5 rounded-full text-[12.5px] transition-all duration-150 cursor-pointer group",
                            subActive
                              ? "apple-sidebar-active text-white font-semibold"
                              : "text-[#525255] font-medium hover:text-[#1d1d1f] hover:bg-black/[0.04] dark:text-[#98989d] dark:hover:text-white dark:hover:bg-white/[0.06]"
                          )}
                        >
                          <SubIcon
                            className={cn(
                              "w-3.5 h-3.5 flex-shrink-0",
                              subActive ? "text-white" : "text-[#636366] dark:text-[#98989d] group-hover:text-[#1d1d1f] dark:group-hover:text-white"
                            )}
                          />
                          <span className="truncate">{sub.label}</span>
                        </div>
                      </Link>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
        {/* Admin-only nav items */}
        {(user?.role === "superadmin" || user?.role === "admin") && (
          <>
            {!collapsed && (
              <div className="px-3 pt-4 pb-1 text-[11px] font-semibold uppercase tracking-wider text-[#636366] dark:text-[#98989d]">
                Admin
              </div>
            )}
            {adminNavItems.map(item => {
              const Icon = item.icon;
              const active = isActive(item.href);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={() => setMobileOpen(false)}
                >
                  <div
                    className={cn(
                      "flex items-center gap-2.5 px-3.5 py-2 rounded-full text-[13.5px] transition-all duration-150 cursor-pointer group",
                      active
                        ? "bg-purple-600 text-white shadow-sm font-semibold"
                        : "text-[#3a3a3c] font-medium hover:text-[#1d1d1f] hover:bg-black/[0.045] dark:text-[#ebebf5]/80 dark:hover:text-white dark:hover:bg-white/[0.06]",
                      collapsed && "justify-center px-2"
                    )}
                  >
                    <Icon
                      className={cn(
                        "w-4 h-4 flex-shrink-0",
                        active
                          ? "text-white"
                          : "text-[#636366] dark:text-[#98989d] group-hover:text-purple-600 dark:group-hover:text-white"
                      )}
                    />
                    {!collapsed && <span className="flex-1">{item.label}</span>}
                  </div>
                </Link>
              );
            })}
          </>
        )}
      </nav>

      {/* Company info */}
      {!collapsed && (
        <div className="px-4 py-3 border-t border-black/[0.06] dark:border-white/[0.08]">
          <div className="flex items-center gap-2.5">
            <div
              className="w-8 h-8 rounded-lg bg-black/[0.04] dark:bg-white/[0.08] flex items-center justify-center flex-shrink-0 overflow-hidden border border-black/[0.06] dark:border-white/[0.08]"
              style={
                companyLogo &&
                !logoError &&
                parsedTenantSettings?.logoHasBackground &&
                parsedTenantSettings?.logoBgColor
                  ? { backgroundColor: parsedTenantSettings.logoBgColor }
                  : undefined
              }
            >
              {companyLogo && !logoError ? (
                <img
                  src={companyLogo}
                  alt={companyName}
                  className="w-full h-full object-contain p-0.5"
                />
              ) : activeProfileMeta.isPf ? (
                <User className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              ) : (
                <Building2 className="w-4 h-4 text-[#636366] dark:text-[#98989d]" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-[#1d1d1f] dark:text-white text-[13px] font-semibold leading-tight break-words">
                {companyName}
              </div>
              <div className="text-[#636366] dark:text-[#98989d] font-medium text-[11.5px] truncate mt-0.5 tabular-nums">
                {activeProfileMeta.subtitle}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Număr și dată build */}
      {!collapsed && (
        <div
          className="px-3 py-2.5 border-t border-black/[0.06] dark:border-white/[0.08] text-center text-[10.5px] leading-tight text-[#636366] dark:text-[#98989d] select-text tabular-nums"
          title={`Build ${__BUILD_NUMBER__} · ${__BUILD_DATE__}`}
        >
          <div className="font-semibold">Build #{__BUILD_NUMBER__}</div>
          <div>{__BUILD_DATE__}</div>
        </div>
      )}
    </div>
  );

  return (
    <div className="relative flex app-shell-height apple-canvas overflow-hidden">
      {/* Unadjusted fixed-bottom viewport probe for iOS Standalone PWA chin calibration */}
      <div
        ref={pwaBottomProbeRef}
        aria-hidden="true"
        style={{
          position: "fixed",
          bottom: 0,
          left: 0,
          width: 0,
          height: 0,
          pointerEvents: "none",
        }}
      />

      {/* Mobile PWA Top Safe-Area Edge Strip (stays active over Dynamic Island / status bar even when mobile header auto-hides) */}
      <div
        aria-hidden="true"
        className="md:hidden fixed top-0 left-0 right-0 pointer-events-none z-20 bg-[#eef2f7]/92 dark:bg-[#09090b]/92 backdrop-blur-md"
        style={{
          height: "env(safe-area-inset-top, 0px)",
          WebkitMaskImage: "linear-gradient(to bottom, #000 68%, transparent 100%)",
          maskImage: "linear-gradient(to bottom, #000 68%, transparent 100%)",
        }}
      />

      {/* Top Canvas Cap behind Floating Header — blocks scrolled cards/numbers from ever peeking out in the gap above <header> */}
      <div
        aria-hidden="true"
        className={cn(
          "fixed top-0 left-0 right-0 pointer-events-none z-[25] apple-header-top-shield max-md:transform-gpu max-md:transition-[transform,opacity] max-md:duration-300 max-md:ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
          mobileTabBarHidden && !mobileOpen && !notifOpen && !userMenuOpen
            ? "max-md:-translate-y-[calc(100%+28px+env(safe-area-inset-top,0px))] max-md:opacity-0"
            : "max-md:translate-y-0 max-md:opacity-100"
        )}
      />

      {/* Top Header — Floating Apple Liquid Glass Functional Bar (sits cleanly below iOS 26 status-bar blur on iPhone 17 Pro Max PWA; auto-hides on mobile scroll down & reappears on scroll up; 100% unchanged on Desktop) */}
      <header
        className={cn(
          "fixed app-top-header-offset left-3 md:left-3.5 right-3 md:right-3.5 h-[52px] md:h-15 apple-glass rounded-[24px] md:rounded-[22px] flex items-center px-2.5 md:px-5 gap-1.5 md:gap-3.5 z-30 min-w-0 max-md:transform-gpu max-md:transition-[transform,opacity] max-md:duration-300 max-md:ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
          mobileTabBarHidden && !mobileOpen && !notifOpen && !userMenuOpen
            ? "max-md:-translate-y-[calc(100%+28px+env(safe-area-inset-top,0px))] max-md:opacity-0 max-md:pointer-events-none"
            : "max-md:translate-y-0 max-md:opacity-100"
        )}
      >
        {/* Logo — Apple Liquid Glass Squircle + SF Pro Lockup */}
        <Link href="/">
          <div className="flex items-center flex-shrink-0 mr-0.5 sm:mr-1.5 cursor-pointer hover:opacity-90 transition-opacity">
            <FacturaSpvLogo iconOnly={collapsed} size="md" />
          </div>
        </Link>

        {/* Mobile menu toggle */}
        <button
          type="button"
          aria-label="Deschide meniul"
          className="md:hidden w-9 h-9 shrink-0 rounded-full apple-btn-glass flex items-center justify-center transition-all touch-manipulation cursor-pointer"
          onClick={() => setMobileOpen(true)}
        >
          <Menu className="w-4 h-4 text-[#3a3a3c] dark:text-[#ebebf5]" />
        </button>

        {/* Desktop Sidebar collapse toggle */}
        <button
          aria-label={collapsed ? "Extinde bara laterală" : "Restrânge bara laterală"}
          className="hidden md:flex w-9 h-9 shrink-0 rounded-full apple-btn-glass items-center justify-center transition-all"
          onClick={() => setCollapsed(!collapsed)}
        >
          <Menu className="w-4 h-4 text-[#3a3a3c] dark:text-[#ebebf5]" />
        </button>

        <div className="flex-1 min-w-0" />

        {/* Live BNR Exchange Rate with date & live indicator */}
        <div className="hidden sm:block shrink-0">
          <BnrExchangeRateHeader />
        </div>

        {/* Multi-currency / country indicator */}
        <div className="hidden sm:flex items-center gap-1.5 px-3 py-1.5 rounded-full apple-btn-glass">
          <Globe className="w-3.5 h-3.5 text-[#636366] dark:text-[#98989d]" />
          <span className="text-xs font-semibold text-[#3a3a3c] dark:text-[#ebebf5]">
            RON
          </span>
        </div>

        {/* Notifications — fără count hardcodat; citirea în popover elimină imediat badge-ul */}
        <Popover open={notifOpen} onOpenChange={handleNotifOpenChange}>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label="Notificări"
              title="Notificări"
              className="relative w-9 h-9 shrink-0 rounded-full apple-btn-glass flex items-center justify-center transition-all cursor-pointer"
            >
              <Bell className="w-4 h-4 text-[#3a3a3c] dark:text-[#ebebf5]" />
              {totalAlertCount > 0 && (
                <span
                  className={`absolute -top-0.5 -right-0.5 min-w-[16px] h-[16px] px-1 rounded-full text-[9.5px] font-bold leading-none tabular-nums flex items-center justify-center text-white ring-2 ring-white dark:ring-[#1c1c1e] ${
                    criticalSmartAlertCount > 0
                      ? "bg-red-600"
                      : unreadBankNotifCount > 0
                        ? "bg-emerald-600"
                        : "bg-blue-600"
                  }`}
                >
                  {totalAlertCount > 99 ? "99+" : totalAlertCount}
                </span>
              )}
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            sideOffset={8}
            className="w-[344px] max-w-[calc(100vw-20px)] p-3.5 apple-glass rounded-[22px] border border-black/[0.08] dark:border-white/[0.12] shadow-xl z-50 overscroll-contain"
          >
            <div className="flex items-center justify-between gap-2 pb-2.5 mb-2.5 border-b border-black/[0.06] dark:border-white/[0.08]">
              <span className="text-[13px] font-semibold text-[#1d1d1f] dark:text-white truncate">
                Notificări & Alerte
              </span>
              <div className="flex items-center gap-1.5 shrink-0">
                {totalAlertCount > 0 && (
                  <Badge className="rounded-full px-2 py-0.5 text-[10.5px] font-semibold bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/50 dark:text-blue-300 dark:border-blue-800 tabular-nums">
                    {totalAlertCount} {totalAlertCount === 1 ? "alertă" : "alerte"}
                  </Badge>
                )}
                {(unreadBankNotifCount > 0 ||
                  unreadSmartAlertCount > 0 ||
                  sessionUnreadBankIds.size > 0 ||
                  sessionUnreadSmartIds.size > 0) && (
                  <button
                    type="button"
                    onClick={() => {
                      setSessionUnreadBankIds(new Set());
                      setSessionUnreadSmartIds(new Set());
                      if (unreadBankNotifCount > 0) {
                        markBankNotifReadMutation.mutate();
                      }
                      if (unreadSmartAlertCount > 0) {
                        markSmartAlertsReadMutation.mutate({});
                      }
                    }}
                    disabled={
                      markBankNotifReadMutation.isPending ||
                      markSmartAlertsReadMutation.isPending
                    }
                    title="Marchează toate notificările ca citite"
                    aria-label="Marchează toate notificările ca citite"
                    className="apple-btn-glass w-7 h-7 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer disabled:opacity-50"
                  >
                    <CheckCheck className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>

            <div className="space-y-2">
              {smartAlerts.length > 0 && (
                <div className="max-h-[210px] overflow-y-auto overscroll-contain space-y-1.5 pr-0.5">
                  {smartAlerts.map((al: any) => {
                    const isCrit = al.severity === "critical";
                    const isContract = al.category === "contract_expiry";
                    const isVisuallyUnread =
                      !al.isRead || sessionUnreadSmartIds.has(Number(al.id));
                    return (
                      <Link
                        key={`smart-al-${al.id}`}
                        href={al.targetHref || "/risc-fiscal-parteneri"}
                        onClick={() => {
                          if (!al.isRead) {
                            markSmartAlertsReadMutation.mutate({ id: al.id });
                          }
                          handleNotifOpenChange(false);
                        }}
                      >
                        <div
                          className={`px-3 py-2.5 rounded-2xl border transition-colors cursor-pointer font-sans tabular-nums ${
                            isVisuallyUnread
                              ? isCrit
                                ? "bg-red-500/[0.07] dark:bg-red-500/[0.14] border-red-500/30 hover:bg-red-500/[0.11]"
                                : "bg-amber-500/[0.08] dark:bg-amber-500/[0.14] border-amber-500/30 hover:bg-amber-500/[0.12]"
                              : "bg-black/[0.025] dark:bg-white/[0.04] border-black/[0.05] dark:border-white/[0.07] hover:bg-black/[0.05]"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 min-w-0">
                            <div className="flex items-center gap-1.5 min-w-0">
                              {isContract ? (
                                <FileSignature
                                  className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0"
                                  aria-hidden="true"
                                />
                              ) : (
                                <AlertCircle
                                  className={`w-3.5 h-3.5 shrink-0 ${
                                    isCrit
                                      ? "text-red-600 dark:text-red-400"
                                      : "text-amber-600 dark:text-amber-400"
                                  }`}
                                  aria-hidden="true"
                                />
                              )}
                              <span className="text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                                {al.title}
                              </span>
                              {isVisuallyUnread && (
                                <span
                                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                    isCrit ? "bg-red-500" : "bg-amber-500"
                                  }`}
                                />
                              )}
                            </div>
                          </div>
                          {al.summary && (
                            <div className="mt-1 text-[11px] text-[#3a3a3c] dark:text-[#d1d1d6] leading-snug break-words">
                              {al.summary}
                            </div>
                          )}
                        </div>
                      </Link>
                    );
                  })}
                </div>
              )}

              {bankNotifs.length > 0 && (
                <div className="max-h-[250px] overflow-y-auto overscroll-contain space-y-1.5 pr-0.5">
                  {bankNotifs.map((n: any) => {
                    const fmtMoney = (v: number) =>
                      Number(v || 0).toLocaleString("ro-RO", {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      });
                    const delta = Number(n.deltaAmount || 0);
                    const isPositive = delta > 0;
                    const deltaLabel = `${delta > 0 ? "+" : delta < 0 ? "-" : ""}${fmtMoney(
                      Math.abs(delta)
                    )}\u00A0${n.currency}`;
                    const timeLabel = (() => {
                      if (!n.createdAt) return "";
                      const d = new Date(n.createdAt);
                      if (Number.isNaN(d.getTime())) return "";
                      return new Intl.DateTimeFormat("ro-RO", {
                        day: "2-digit",
                        month: "2-digit",
                        hour: "2-digit",
                        minute: "2-digit",
                      }).format(d);
                    })();
                    const resolvedStmtId = Number(
                      n.statementId || n.fallbackStatementId || 0
                    );
                    const resolvedTxIds: number[] = Array.isArray(
                      n.transactionIds
                    )
                      ? n.transactionIds
                          .map((x: any) => Number(x))
                          .filter((x: number) => Number.isFinite(x) && x > 0)
                      : n.transactionId
                        ? [Number(n.transactionId)]
                        : [];
                    const isVisuallyUnread =
                      !n.isRead || sessionUnreadBankIds.has(Number(n.id));

                    return (
                      <div
                        key={n.id}
                        role="button"
                        tabIndex={0}
                        data-testid={`bell-bank-notif-${n.id}`}
                        onClick={() => {
                          if (!n.isRead) {
                            markBankNotifReadMutation.mutate({ id: n.id });
                          }
                          handleNotifOpenChange(false);
                          if (resolvedStmtId > 0) {
                            setNotifStatementModal({
                              notifId: Number(n.id),
                              statementId: resolvedStmtId,
                              highlightTransactionIds: resolvedTxIds,
                              pendingBalanceNotice:
                                n.isPendingSettlement &&
                                resolvedTxIds.length === 0
                                  ? {
                                      id: Number(n.id),
                                      bankName: String(n.bankName || "Bancă"),
                                      iban: n.iban || null,
                                      currency: String(n.currency || "RON"),
                                      deltaAmount: delta,
                                      previousBalance: Number(
                                        n.previousBalance || 0
                                      ),
                                      newBalance: Number(n.newBalance || 0),
                                      createdAt: n.createdAt || null,
                                    }
                                  : null,
                            });
                          } else {
                            setLocation("/evidenta-banca");
                          }
                        }}
                        onKeyDown={(ev) => {
                          if (ev.key === "Enter" || ev.key === " ") {
                            ev.preventDefault();
                            (ev.currentTarget as HTMLDivElement).click();
                          }
                        }}
                        className={`px-3 py-2.5 rounded-2xl border transition-colors cursor-pointer font-sans tabular-nums ${
                          isVisuallyUnread
                            ? "bg-emerald-500/[0.06] dark:bg-emerald-400/[0.10] border-emerald-500/25 hover:bg-emerald-500/[0.10] dark:hover:bg-emerald-400/[0.15]"
                            : "bg-black/[0.025] dark:bg-white/[0.04] border-black/[0.05] dark:border-white/[0.07] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 min-w-0">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <Landmark
                              className="w-3.5 h-3.5 text-[#3a3a3c] dark:text-[#ebebf5] shrink-0"
                              aria-hidden="true"
                            />
                            <span className="text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                              {n.bankName}
                            </span>
                            <span className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-black/[0.05] dark:bg-white/[0.09] text-[#3a3a3c] dark:text-[#ebebf5] shrink-0">
                              {n.currency}
                            </span>
                            {isVisuallyUnread && (
                              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                            )}
                          </div>
                          {timeLabel && (
                            <span className="text-[10.5px] text-[#6e6e73] dark:text-[#98989d] shrink-0">
                              {timeLabel}
                            </span>
                          )}
                        </div>

                        <div className="mt-1 flex items-baseline justify-between gap-2 flex-wrap">
                          <span
                            className={`text-[13px] font-bold leading-tight ${
                              isPositive
                                ? "text-emerald-600 dark:text-emerald-400"
                                : "text-[#1d1d1f] dark:text-[#f5f5f7]"
                            }`}
                          >
                            {deltaLabel}
                          </span>
                          <span className="text-[11px] text-[#636366] dark:text-[#98989d] truncate">
                            Sold: {fmtMoney(n.previousBalance)} →{" "}
                            {fmtMoney(n.newBalance)} {n.currency}
                          </span>
                        </div>

                        {n.summary ? (
                          <div className="mt-0.5 text-[11px] text-[#3a3a3c] dark:text-[#d1d1d6] truncate">
                            {n.summary}
                          </div>
                        ) : n.isPendingSettlement ? (
                          <div className="mt-0.5 text-[10.5px] text-amber-700 dark:text-amber-300 truncate">
                            În curs de decontare la bancă · Vezi extrasul
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}

              {bankNotifs.length === 0 && smartAlerts.length === 0 && (
                <div className="px-3 py-2.5 rounded-2xl bg-black/[0.03] dark:bg-white/[0.05] border border-black/[0.05] dark:border-white/[0.07]">
                  <p className="text-xs text-[#636366] dark:text-[#98989d] leading-relaxed">
                    Nu există alerte noi. Toate documentele și soldurile sunt la zi.
                  </p>
                </div>
              )}

              <div className="flex flex-col gap-1.5 pt-1">
                {canViewBanking && (
                  <Link href="/evidenta-banca" onClick={() => setNotifOpen(false)}>
                    <div className="w-full flex items-center justify-between px-3 py-2 rounded-full apple-btn-glass text-xs font-semibold text-[#1d1d1f] dark:text-white hover:bg-black/[0.05] dark:hover:bg-white/[0.08] transition-colors cursor-pointer">
                      <span className="flex items-center gap-2">
                        <Landmark className="w-3.5 h-3.5 text-[#1d1d1f] dark:text-[#f5f5f7]" />
                        Solduri & Evidență Bancă
                      </span>
                      <ChevronRight className="w-3.5 h-3.5 text-[#636366] dark:text-[#98989d]" />
                    </div>
                  </Link>
                )}
                <Link href="/spv" onClick={() => setNotifOpen(false)}>
                  <div className="w-full flex items-center justify-between px-3 py-2 rounded-full apple-btn-glass text-xs font-semibold text-[#1d1d1f] dark:text-white hover:bg-black/[0.05] dark:hover:bg-white/[0.08] transition-colors cursor-pointer">
                    <span className="flex items-center gap-2">
                      <Inbox className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                      Mesaje & Recipise SPV ANAF
                    </span>
                    <ChevronRight className="w-3.5 h-3.5 text-[#636366] dark:text-[#98989d]" />
                  </div>
                </Link>
                <Link href="/setari?tab=notifications" onClick={() => setNotifOpen(false)}>
                  <div className="w-full flex items-center justify-between px-3 py-2 rounded-full apple-btn-glass text-xs font-medium text-[#3a3a3c] dark:text-[#ebebf5] hover:bg-black/[0.05] dark:hover:bg-white/[0.08] transition-colors cursor-pointer">
                    <span className="flex items-center gap-2">
                      <Settings className="w-3.5 h-3.5 text-[#636366] dark:text-[#98989d]" />
                      Setări notificări
                    </span>
                    <ChevronRight className="w-3.5 h-3.5 text-[#636366] dark:text-[#98989d]" />
                  </div>
                </Link>
              </div>
            </div>
          </PopoverContent>
        </Popover>

        {/* Fullscreen toggle */}
        <button
          type="button"
          onClick={toggleFullscreen}
          aria-label={isFullscreen ? "Ieși din ecran complet" : "Ecran complet"}
          title={isFullscreen ? "Ieși din ecran complet" : "Ecran complet"}
          className="hidden sm:flex w-9 h-9 rounded-full apple-btn-glass items-center justify-center transition-all cursor-pointer"
        >
          {isFullscreen ? (
            <Minimize2 className="w-3.5 h-3.5 text-[#3a3a3c] dark:text-[#ebebf5]" />
          ) : (
            <Maximize2 className="w-3.5 h-3.5 text-[#3a3a3c] dark:text-[#ebebf5]" />
          )}
        </button>

        {/* Theme toggle */}
        <button
          onClick={toggleTheme}
          aria-label={theme === "dark" ? "Comută la modul luminos" : "Comută la modul întunecat"}
          title={theme === "dark" ? "Mod luminos" : "Mod întunecat"}
          className="w-9 h-9 shrink-0 rounded-full apple-btn-glass flex items-center justify-center transition-all cursor-pointer"
        >
          {theme === "dark" ? (
            <Sun className="w-4 h-4 text-[#ebebf5]" />
          ) : (
            <Moon className="w-4 h-4 text-[#3a3a3c]" />
          )}
        </button>

        {/* User / Active Company Executive Capsule */}
        <DropdownMenu open={userMenuOpen} onOpenChange={setUserMenuOpen}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="h-9 pl-1 pr-1 sm:pr-2.5 rounded-full apple-btn-glass flex items-center gap-2 cursor-pointer transition-all shrink-0 max-w-[230px]"
              title={companyName}
            >
              <div
                className={cn(
                  "relative w-7 h-7 rounded-full flex items-center justify-center shrink-0 shadow-2xs",
                  companyLogo && !logoError
                    ? "bg-white dark:bg-slate-800 border border-black/[0.08] dark:border-white/[0.12] overflow-hidden p-0.5"
                    : activeProfileMeta.isPf
                      ? "bg-gradient-to-br from-indigo-500 to-indigo-700 text-white text-[11px] font-bold"
                      : "bg-gradient-to-br from-emerald-600 to-teal-700 text-white text-[11px] font-bold"
                )}
                style={
                  companyLogo &&
                  !logoError &&
                  parsedTenantSettings?.logoHasBackground &&
                  parsedTenantSettings?.logoBgColor
                    ? { backgroundColor: parsedTenantSettings.logoBgColor }
                    : undefined
                }
              >
                {companyLogo && !logoError ? (
                  <img
                    src={companyLogo}
                    alt={companyName}
                    onError={() => setLogoError(true)}
                    className="w-full h-full object-contain rounded-full"
                  />
                ) : activeProfileMeta.isPf ? (
                  <User className="w-3.5 h-3.5 text-white" />
                ) : (
                  (companyName || user?.name || "U")
                    .split(/\s+/)
                    .filter(Boolean)
                    .slice(0, 2)
                    .map((w: string) => w[0]?.toUpperCase())
                    .join("") || "U"
                )}
                <span className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-[#1c1c1e]" />
              </div>

              <div className="hidden sm:flex flex-col items-start min-w-0 leading-tight text-left">
                <span className="text-[11.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] truncate max-w-[140px]">
                  {companyName}
                </span>
                <span className="text-[10px] font-semibold text-emerald-600 dark:text-emerald-400 truncate max-w-[140px] tabular-nums">
                  {activeProfileMeta.subtitle ||
                    ((user as any)?.role === "superadmin" ? "Super Admin" : "Activ")}
                </span>
              </div>

              <ChevronDown className="hidden sm:block w-3.5 h-3.5 text-[#6e6e73] dark:text-[#98989d] shrink-0" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-72">
            <div className="px-3 py-2 text-xs text-slate-500">
              <div className="flex items-center gap-2.5 mb-1">
                {companyLogo && !logoError ? (
                  <div
                    className="w-7 h-7 rounded border border-slate-200 dark:border-slate-700 flex items-center justify-center overflow-hidden flex-shrink-0 bg-white dark:bg-slate-800 p-0.5"
                    style={
                      parsedTenantSettings?.logoHasBackground && parsedTenantSettings?.logoBgColor
                        ? { backgroundColor: parsedTenantSettings.logoBgColor }
                        : undefined
                    }
                  >
                    <img
                      src={companyLogo}
                      alt={companyName}
                      className="w-full h-full object-contain"
                    />
                  </div>
                ) : activeProfileMeta.isPf ? (
                  <div className="w-7 h-7 rounded border border-indigo-200 dark:border-indigo-800 flex items-center justify-center flex-shrink-0 bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400">
                    <User className="w-3.5 h-3.5" />
                  </div>
                ) : null}
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-slate-900 dark:text-white truncate">
                    {companyName}
                  </div>
                  <div className="text-[11px] truncate text-slate-500 tabular-nums">
                    {activeProfileMeta.isPf && activeProfileMeta.cleanCode
                      ? `CNP ${activeProfileMeta.cleanCode}`
                      : user?.email || ""}
                  </div>
                </div>
              </div>
            </div>
            <div className="border-t border-slate-200 dark:border-slate-700 my-1" />
            <div className="px-2 py-1.5 space-y-1">
              <div className="px-1 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Comută Profilul
              </div>
              <button
                type="button"
                disabled={switchTenantMutation.isPending}
                onClick={() => {
                  if (entityPair?.activeType === "pf" && entityPair?.pj?.id) {
                    targetSwitchTypeRef.current = "pj";
                    switchTenantMutation.mutate({ tenantId: Number(entityPair.pj.id) });
                  }
                }}
                className={cn(
                  "w-full rounded-lg px-2.5 py-2 text-left flex items-center gap-2.5 transition-colors cursor-pointer border",
                  entityPair?.activeType !== "pf"
                    ? "bg-blue-50/70 border-blue-200 dark:bg-blue-950/40 dark:border-blue-800"
                    : "bg-transparent border-transparent hover:bg-slate-100 dark:hover:bg-slate-800"
                )}
              >
                <div className="w-7 h-7 rounded-md bg-blue-100/80 dark:bg-blue-950/70 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
                  <Building2 className="w-3.5 h-3.5" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                    {entityPair?.pj?.name || companyName}
                  </div>
                  <div className="text-[10.5px] text-slate-500 truncate tabular-nums">
                    {entityPair?.pj?.cui
                      ? `Persoană Juridică · ${
                          String(entityPair.pj.cui).toUpperCase().startsWith("RO")
                            ? entityPair.pj.cui
                            : `RO${entityPair.pj.cui}`
                        }`
                      : "Persoană Juridică"}
                  </div>
                </div>
                {entityPair?.activeType !== "pf" && (
                  <Check className="w-4 h-4 text-blue-600 shrink-0" />
                )}
              </button>

              {entityPair?.pf ? (
                <button
                  type="button"
                  disabled={switchTenantMutation.isPending}
                  onClick={() => {
                    if (entityPair.activeType !== "pf") {
                      targetSwitchTypeRef.current = "pf";
                      switchTenantMutation.mutate({ tenantId: Number(entityPair.pf!.id) });
                    }
                  }}
                  className={cn(
                    "w-full rounded-lg px-2.5 py-2 text-left flex items-center gap-2.5 transition-colors cursor-pointer border",
                    entityPair.activeType === "pf"
                      ? "bg-indigo-50/80 border-indigo-200 dark:bg-indigo-950/50 dark:border-indigo-800"
                      : "bg-transparent border-transparent hover:bg-slate-100 dark:hover:bg-slate-800"
                  )}
                >
                  <div className="w-7 h-7 rounded-md bg-indigo-100/80 dark:bg-indigo-950/70 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
                    <User className="w-3.5 h-3.5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                      {entityPair.pf.name}
                    </div>
                    <div className="text-[10.5px] text-slate-500 truncate tabular-nums">
                      {entityPair.pf.cui
                        ? `Persoană Fizică · CNP ${entityPair.pf.cui}`
                        : "Persoană Fizică"}
                    </div>
                  </div>
                  {entityPair.activeType === "pf" && (
                    <Check className="w-4 h-4 text-indigo-600 shrink-0" />
                  )}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setLocation("/setari?tab=pf")}
                  className="w-full rounded-lg px-2.5 py-2 text-left flex items-center gap-2.5 transition-colors cursor-pointer border border-dashed border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <div className="w-7 h-7 rounded-md bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
                    <User className="w-3.5 h-3.5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-semibold text-indigo-600 dark:text-indigo-400 truncate">
                      + Adaugă Persoană Fizică (CNP)
                    </div>
                    <div className="text-[10.5px] text-slate-500 truncate">
                      Configurează profilul separat în Setări
                    </div>
                  </div>
                </button>
              )}
            </div>
            <div className="border-t border-slate-200 dark:border-slate-700 my-1" />
            {canManualLock && (
              <DropdownMenuItem
                onClick={() => handleLockScreen()}
                className="cursor-pointer text-slate-600 dark:text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 flex items-center"
              >
                <Lock className="w-4 h-4 mr-2" />
                <span>Blochează ecranul</span>
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              onClick={logout}
              className="cursor-pointer text-slate-600 dark:text-slate-500 hover:text-red-600 dark:hover:text-red-400"
            >
              <LogOut className="w-4 h-4 mr-2" />
              Deconectare
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      {/* Bottom Area (Sidebar + Main Content scrolling smoothly beneath Floating Liquid Glass Header) */}
      <div className="flex-1 flex min-w-0 h-full">
        {/* Desktop Sidebar — Apple Liquid Glass Functional Layer */}
        <aside
          className={cn(
            "hidden md:flex flex-col apple-glass rounded-[22px] overflow-hidden transition-all duration-300 flex-shrink-0 mt-[76px] sm:mt-[84px] mb-2.5 sm:mb-3.5 ml-2.5 sm:ml-3.5 z-20",
            collapsed ? "w-20" : "w-64"
          )}
        >
          <SidebarContent />
        </aside>

        {/* Mobile Sidebar Overlay (PWA Safe-Area Aware) */}
        {mobileOpen && (
          <div
            className="fixed top-0 left-0 right-0 z-50 md:hidden overscroll-contain"
            style={{
              bottom: "calc(0px - var(--ios-pwa-chin-fix, 0px))",
            }}
          >
            <div
              className="absolute inset-0 bg-black/45 dark:bg-black/65 backdrop-blur-sm"
              onClick={() => setMobileOpen(false)}
            />
            <aside
              className="absolute left-0 top-0 bottom-0 w-[min(84vw,304px)] apple-glass rounded-r-[26px] overflow-hidden flex flex-col shadow-2xl overscroll-contain"
              style={{
                paddingTop: "max(env(safe-area-inset-top, 0px), 10px)",
                paddingBottom: "max(env(safe-area-inset-bottom, 0px), 10px)",
              }}
            >
              <div className="px-3.5 pt-2 pb-2 border-b border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between shrink-0">
                <FacturaSpvLogo size="sm" />
                <button
                  type="button"
                  onClick={() => setMobileOpen(false)}
                  title="Închide meniul"
                  aria-label="Închide meniul"
                  className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>
              <div className="flex-1 min-h-0 overflow-hidden">
                <SidebarContent />
              </div>
            </aside>
          </div>
        )}

        {/* Page Content — Full-height scroll container so content refracts behind floating Liquid Glass Header & Floating Bottom Tab Bar */}
        <main
          ref={mainScrollRef}
          onScroll={handleMainScroll}
          className="flex-1 h-full overflow-y-auto overflow-x-hidden app-main-top-padding px-2.5 sm:px-3.5 pb-[calc(env(safe-area-inset-bottom,0px)+100px)] md:pb-12"
        >
          {isCurrentRouteRestrictedByTeamRole ? (
            <div className="max-w-lg mx-auto mt-12 apple-surface p-6 rounded-2xl text-center space-y-3 border border-black/[0.06] dark:border-white/[0.09]">
              <div className="w-11 h-11 rounded-2xl bg-amber-500/12 text-amber-600 dark:text-amber-400 mx-auto flex items-center justify-center">
                <Lock className="w-5 h-5" />
              </div>
              <h2 className="text-[17px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Acces restricționat pe acest rol
              </h2>
              <p className="text-[13.5px] text-[#6e6e73] dark:text-[#98989d] leading-relaxed">
                Rolul tău pe această firmă nu include acces la soldurile bancare PSD2, extrasele de cont sau raportul P&L managerial.
              </p>
              <div className="pt-1">
                <Link href="/dashboard">
                  <span
                    style={{ backgroundColor: themeColor }}
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-full text-xs font-semibold text-white shadow-sm cursor-pointer"
                  >
                    Înapoi la Dashboard
                  </span>
                </Link>
              </div>
            </div>
          ) : (
            children
          )}
        </main>
      </div>

      {/* Mobile Floating Detached Rounded Apple Liquid Glass Bottom Tab Bar (Acasă · Facturi · Extrase · Meniu) */}
      <nav
        aria-label="Navigare mobilă principală"
        style={{
          bottom:
            "calc(max(10px, env(safe-area-inset-bottom, 0px) - 18px) - var(--ios-pwa-chin-fix, 0px))",
        }}
        className={cn(
          "md:hidden fixed left-3.5 right-3.5 max-w-[384px] mx-auto h-[62px] p-1.5 rounded-full apple-glass border border-white/70 dark:border-white/[0.14] shadow-[0_12px_34px_-6px_rgba(15,23,42,0.22),0_2px_10px_rgba(15,23,42,0.08),inset_0_1px_0_rgba(255,255,255,0.82)] dark:shadow-[0_16px_40px_-6px_rgba(0,0,0,0.72),inset_0_0.5px_0_rgba(255,255,255,0.16)] z-40 transform-gpu transition-[transform,opacity] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
          mobileTabBarHidden && !mobileOpen && !notifOpen && !userMenuOpen
            ? "translate-y-[calc(100%+40px+env(safe-area-inset-bottom,0px))] opacity-0 pointer-events-none"
            : "translate-y-0 opacity-100"
        )}
      >
        <div className="grid grid-cols-4 items-center w-full h-full gap-1">
          {(() => {
            const isHomeActive =
              !mobileOpen && (location === "/dashboard" || location === "/");
            const isInvoicesActive =
              !mobileOpen &&
              (location.startsWith("/facturi") ||
                location.startsWith("/re-facturi") ||
                location.startsWith("/arhiva-facturi") ||
                location.startsWith("/devize") ||
                location.startsWith("/jurnal-spv") ||
                location.startsWith("/evidenta-emailuri"));
            const isStatementsActive =
              !mobileOpen &&
              (location.startsWith("/extrase-cont") ||
                location.startsWith("/evidenta-banca"));
            const isMenuActive = mobileOpen;

            const tabs: Array<{
              key: string;
              label: string;
              icon: React.ComponentType<{ className?: string }>;
              active: boolean;
              href?: string;
              onClick?: () => void;
            }> = [
              {
                key: "home",
                label: "Acasă",
                icon: LayoutDashboard,
                active: isHomeActive,
                href: "/dashboard",
                onClick: () => setMobileOpen(false),
              },
              {
                key: "invoices",
                label: "Facturi",
                icon: FileText,
                active: isInvoicesActive,
                href: "/facturi",
                onClick: () => setMobileOpen(false),
              },
              canViewBanking
                ? {
                    key: "statements",
                    label: "Extrase",
                    icon: Landmark,
                    active: isStatementsActive,
                    href: "/extrase-cont",
                    onClick: () => setMobileOpen(false),
                  }
                : {
                    key: "receipts",
                    label: "Bonuri",
                    icon: Receipt,
                    active: !mobileOpen && location.startsWith("/bonuri-deconturi"),
                    href: "/bonuri-deconturi",
                    onClick: () => setMobileOpen(false),
                  },
              {
                key: "menu",
                label: "Meniu",
                icon: Menu,
                active: isMenuActive,
                onClick: () => setMobileOpen((prev) => !prev),
              },
            ];

            return tabs.map((tab) => {
              const TabIcon = tab.icon;
              const inner = (
                <div
                  style={tab.active ? { color: themeColor } : undefined}
                  className={cn(
                    "flex flex-col items-center justify-center w-full h-[50px] gap-0.5 rounded-full transition-all select-none touch-manipulation cursor-pointer",
                    tab.active
                      ? "bg-white/92 dark:bg-white/[0.12] shadow-[0_2px_8px_rgba(0,0,0,0.08),inset_0_0.5px_0_rgba(255,255,255,0.9)] dark:shadow-[0_2px_10px_rgba(0,0,0,0.35)]"
                      : "text-[#525255] hover:text-[#1d1d1f] dark:text-[#a1a1a6] dark:hover:text-white active:bg-black/[0.05] dark:active:bg-white/[0.08]"
                  )}
                >
                  <TabIcon
                    className={cn(
                      "w-[19px] h-[19px] shrink-0",
                      tab.active ? "stroke-[2.3px]" : "stroke-[1.9px]"
                    )}
                  />
                  <span
                    className={cn(
                      "text-[10.5px] leading-none tracking-[-0.01em] truncate max-w-full px-1",
                      tab.active ? "font-semibold" : "font-medium"
                    )}
                  >
                    {tab.label}
                  </span>
                </div>
              );

              if (tab.href) {
                return (
                  <Link
                    key={tab.key}
                    href={tab.href}
                    onClick={tab.onClick}
                    className="block w-full"
                  >
                    {inner}
                  </Link>
                );
              }

              return (
                <button
                  key={tab.key}
                  type="button"
                  aria-label="Meniu"
                  aria-expanded={mobileOpen}
                  onClick={tab.onClick}
                  className="block w-full focus:outline-none"
                >
                  {inner}
                </button>
              );
            });
          })()}
        </div>
      </nav>

      {/* Direct Statement & Highlighted Transaction Modal opened from Bell Notifications */}
      {notifStatementModal && (
        <BankStatementDetailModal
          statementId={notifStatementModal.statementId}
          highlightTransactionIds={notifStatementModal.highlightTransactionIds}
          pendingBalanceNotice={notifStatementModal.pendingBalanceNotice}
          onClose={() => setNotifStatementModal(null)}
          onPendingSynced={() => {
            obNotifsQuery.refetch();
          }}
          onOpenPdf={(doc) =>
            setNotifPdfPreview({
              isOpen: true,
              title: doc.title,
              pdfUrl: doc.pdfUrl,
              filename: doc.filename,
            })
          }
        />
      )}

      {notifPdfPreview.isOpen && (
        <DocumentModalPreview
          isOpen={notifPdfPreview.isOpen}
          onClose={() =>
            setNotifPdfPreview((prev) => ({
              ...prev,
              isOpen: false,
              pdfUrl: null,
            }))
          }
          title={notifPdfPreview.title}
          pdfUrl={notifPdfPreview.pdfUrl}
          filename={notifPdfPreview.filename}
          type="invoice"
        />
      )}
    </div>
  );
}
