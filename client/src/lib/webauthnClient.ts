// Browser WebAuthn (Apple Passkeys — Face ID / Touch ID) & Team RBAC Client Helpers

export type BiometricKind = "faceId" | "touchId" | "passkey";

export interface BiometricMethodInfo {
  kind: BiometricKind;
  shortLabel: string;
  buttonLoginLabel: string;
  buttonUnlockLabel: string;
  buttonActivateLabel: string;
  deviceDefaultName: string;
}

export type BiometricAppLockScope = "mobile_pwa" | "all";

export interface AccountBiometricLockStateClient {
  passkeyCount: number;
  configuredAppLockEnabled: boolean;
  appLockEnabled: boolean;
  appLockScope: BiometricAppLockScope;
  reLockAfterSeconds: number;
}

export type GranularTeamRole = "admin" | "facturare" | "gestiune" | "contabil";

export interface TeamPermissionsClient {
  teamRole: GranularTeamRole;
  canViewBankingAndBalances: boolean;
  canViewManagerialPnl: boolean;
  canManageTeamAndSecurity: boolean;
  canEditInvoices: boolean;
  canEditGestiune: boolean;
  canScanReceipts: boolean;
}

export interface PasskeySummaryClient {
  id: number;
  accountId: number;
  credentialId: string;
  coseAlg: number;
  signCount: number;
  deviceName: string;
  transports: string[];
  lastUsedAt: string | null;
  createdAt: string;
}

export interface TeamMemberClient {
  membershipId: number;
  userId: number;
  email: string;
  displayName: string | null;
  dbRole: string;
  accountRole: string;
  teamRole: GranularTeamRole;
  isActive: boolean;
  lastLoginAt: string | null;
  passkeyCount: number;
  createdAt: string | null;
}

export interface TeamRoleDefinition {
  id: GranularTeamRole;
  title: string;
  shortBadge: string;
  summary: string;
  bankingNote: string;
}

export const TEAM_ROLE_DEFINITIONS: readonly TeamRoleDefinition[] = [
  {
    id: "admin",
    title: "Administrator complet",
    shortBadge: "Administrator complet",
    summary:
      "Acces integral: Facturare, Gestiune, SPV ANAF, Extrase & Solduri Bancare PSD2, P&L Managerial, Setări și Echipă.",
    bankingNote: "Include solduri PSD2 & P&L",
  },
  {
    id: "facturare",
    title: "Facturare & Vânzări — fără solduri bancare & P&L",
    shortBadge: "Facturare & Vânzări",
    summary:
      "Facturi emise, Proforme, Avize, Abonamente, Recurente, Devize, Clienți, Contracte, SPV și Scanare Bonuri OCR.",
    bankingNote: "Fără bănci PSD2 & P&L",
  },
  {
    id: "gestiune",
    title: "Gestiune & Achiziții — fără solduri bancare & P&L",
    shortBadge: "Gestiune & Achiziții",
    summary:
      "Inventar, Multi-Gestiune, RO e-Transport, NIR, Bonuri Consum, Catalog, Furnizori, Arhivă și Scanare Bonuri OCR.",
    bankingNote: "Fără bănci PSD2 & P&L",
  },
  {
    id: "contabil",
    title: "Contabil Intern — citire & export complet",
    shortBadge: "Contabil Intern",
    summary:
      "Citire și export pe Facturi, SPV, Extrase de Cont, Evidență Bancă, Închidere Lună & Dosar ZIP SAGA, Rapoarte și Risc Fiscal.",
    bankingNote: "Citire & export contabil",
  },
] as const;

export function base64UrlToArrayBuffer(base64url: string): ArrayBuffer {
  const cleaned = String(base64url || "")
    .trim()
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  const padLen = (4 - (cleaned.length % 4)) % 4;
  const padded = cleaned + "=".repeat(padLen);
  const binary = window.atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export function arrayBufferToBase64Url(
  buffer: ArrayBuffer | ArrayBufferView
): string {
  const bytes =
    buffer instanceof ArrayBuffer
      ? new Uint8Array(buffer)
      : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...Array.from(slice));
  }
  return window
    .btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function isWebAuthnSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.PublicKeyCredential !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof navigator.credentials !== "undefined" &&
    typeof navigator.credentials.create === "function" &&
    typeof navigator.credentials.get === "function"
  );
}

/**
 * Identifies the biometric method appropriate to the user's device per Apple HIG (`managing-accounts.md`):
 * - "Face ID" on iPhone / iPad
 * - "Touch ID" on Mac
 * - "Passkey Biometric" on Windows / Android / Linux
 */
export function getBiometricMethodLabel(
  userAgentOverride?: string,
  maxTouchPointsOverride?: number
): BiometricMethodInfo {
  const ua =
    userAgentOverride ??
    (typeof navigator !== "undefined" ? navigator.userAgent || "" : "");
  const touchPoints =
    maxTouchPointsOverride ??
    (typeof navigator !== "undefined" ? navigator.maxTouchPoints || 0 : 0);

  const minScreenDim =
    typeof window !== "undefined" && window.screen
      ? Math.min(
          Number(window.screen.width || 9999),
          Number(window.screen.height || 9999)
        )
      : 9999;

  const isDesktopModeTouchApple =
    /Macintosh|Mac OS X/i.test(ua) && touchPoints > 1;
  const isIphoneOrIpod =
    /iPhone|iPod/i.test(ua) || (isDesktopModeTouchApple && minScreenDim < 600);
  const isIpad =
    /iPad/i.test(ua) || (isDesktopModeTouchApple && minScreenDim >= 600);

  if (isIphoneOrIpod || isIpad) {
    return {
      kind: "faceId",
      shortLabel: "Face ID",
      buttonLoginLabel: "Autentificare cu Face ID",
      buttonUnlockLabel: "Deblochează cu Face ID",
      buttonActivateLabel: "Activează Face ID pe acest dispozitiv",
      deviceDefaultName: isIpad ? "iPad (Face ID)" : "iPhone (Face ID)",
    };
  }

  if (/Macintosh|Mac OS X/i.test(ua)) {
    return {
      kind: "touchId",
      shortLabel: "Touch ID",
      buttonLoginLabel: "Autentificare cu Touch ID",
      buttonUnlockLabel: "Deblochează cu Touch ID",
      buttonActivateLabel: "Activează Touch ID pe acest Mac",
      deviceDefaultName: "Mac (Touch ID)",
    };
  }

  return {
    kind: "passkey",
    shortLabel: "Passkey Biometric",
    buttonLoginLabel: "Autentificare cu Passkey Biometric",
    buttonUnlockLabel: "Deblochează cu Passkey Biometric",
    buttonActivateLabel: "Activează Passkey Biometric",
    deviceDefaultName: "Dispozitiv Passkey",
  };
}

export const BIOMETRIC_LOCK_EVENT = "smart-invoice-biometric-lock-changed";

/**
 * Returns true when running on a phone, tablet (including iOS/iPadOS Desktop-mode UA),
 * or inside an installed Standalone Home Screen / Dock PWA.
 */
export function isMobileOrTabletOrStandalonePwa(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") {
    return false;
  }
  const ua = navigator.userAgent || "";
  if (/iPhone|iPad|iPod|Android|Mobile/i.test(ua)) {
    return true;
  }
  const touchPoints = Number(navigator.maxTouchPoints || 0);
  if (/Macintosh|Mac OS X/i.test(ua) && touchPoints > 1) {
    return true;
  }
  const isStandaloneDisplay =
    (typeof window.matchMedia === "function" &&
      window.matchMedia("(display-mode: standalone)").matches) ||
    Boolean((navigator as unknown as { standalone?: boolean }).standalone);
  if (isStandaloneDisplay) {
    return true;
  }
  if (touchPoints > 0 && window.innerWidth < 1024) {
    return true;
  }
  return false;
}

export function isBiometricSessionUnlocked(
  accountId: number | string | null | undefined
): boolean {
  if (!accountId) return false;
  try {
    if (
      sessionStorage.getItem(`smart_invoice_bio_forced_${accountId}`) === "1"
    ) {
      return false;
    }
    return (
      sessionStorage.getItem(`smart_invoice_bio_unlocked_${accountId}`) === "1"
    );
  } catch {
    return false;
  }
}

export function isBiometricSessionForceLocked(
  accountId: number | string | null | undefined
): boolean {
  if (!accountId) return false;
  try {
    return (
      sessionStorage.getItem(`smart_invoice_bio_forced_${accountId}`) === "1"
    );
  } catch {
    return false;
  }
}

export function markBiometricSessionUnlocked(
  accountId: number | string | null | undefined
): void {
  if (!accountId) return;
  try {
    sessionStorage.setItem(`smart_invoice_bio_unlocked_${accountId}`, "1");
    sessionStorage.removeItem(`smart_invoice_bio_forced_${accountId}`);
    sessionStorage.removeItem(`smart_invoice_bio_hidden_at_${accountId}`);
  } catch {}
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(BIOMETRIC_LOCK_EVENT));
  }
}

export function lockBiometricSessionNow(
  accountId: number | string | null | undefined,
  forceOnCurrentDevice = false
): void {
  if (!accountId) return;
  try {
    sessionStorage.removeItem(`smart_invoice_bio_unlocked_${accountId}`);
    sessionStorage.removeItem(`smart_invoice_bio_hidden_at_${accountId}`);
    if (forceOnCurrentDevice) {
      sessionStorage.setItem(`smart_invoice_bio_forced_${accountId}`, "1");
    }
  } catch {}
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(BIOMETRIC_LOCK_EVENT));
  }
}

const VALID_TRANSPORTS = new Set<AuthenticatorTransport>([
  "ble",
  "hybrid",
  "internal",
  "nfc",
  "usb",
]);

function filterValidTransports(
  transports?: string[]
): AuthenticatorTransport[] | undefined {
  if (!transports || transports.length === 0) return undefined;
  const filtered = transports.filter((t): t is AuthenticatorTransport =>
    VALID_TRANSPORTS.has(t as AuthenticatorTransport)
  );
  return filtered.length > 0 ? filtered : undefined;
}

export interface PasskeyRegistrationOptionsFromServer {
  challenge: string;
  rp: { name: string; id: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: Array<{ type: "public-key"; alg: number }>;
  excludeCredentials?: Array<{
    id: string;
    type: "public-key";
    transports?: string[];
  }>;
  authenticatorSelection?: {
    authenticatorAttachment?: AuthenticatorAttachment;
    residentKey?: ResidentKeyRequirement;
    requireResidentKey?: boolean;
    userVerification?: UserVerificationRequirement;
  };
  attestation?: AttestationConveyancePreference;
  timeout?: number;
}

export interface BrowserPasskeyRegistrationResult {
  challenge: string;
  credentialId: string;
  clientDataJSON: string;
  attestationObject: string;
  transports?: string[];
}

export async function startBrowserPasskeyRegistration(
  optionsFromServer: PasskeyRegistrationOptionsFromServer
): Promise<BrowserPasskeyRegistrationResult> {
  if (!isWebAuthnSupported()) {
    throw new Error(
      "Acest browser sau dispozitiv nu suportă autentificarea biometrică WebAuthn Passkeys."
    );
  }

  const publicKey: PublicKeyCredentialCreationOptions = {
    challenge: base64UrlToArrayBuffer(optionsFromServer.challenge),
    rp: optionsFromServer.rp,
    user: {
      id: base64UrlToArrayBuffer(optionsFromServer.user.id),
      name: optionsFromServer.user.name,
      displayName: optionsFromServer.user.displayName,
    },
    pubKeyCredParams: optionsFromServer.pubKeyCredParams,
    excludeCredentials: (optionsFromServer.excludeCredentials || []).map(
      (cred) => ({
        id: base64UrlToArrayBuffer(cred.id),
        type: "public-key" as const,
        transports: filterValidTransports(cred.transports),
      })
    ),
    authenticatorSelection: optionsFromServer.authenticatorSelection,
    attestation: optionsFromServer.attestation ?? "none",
    timeout: optionsFromServer.timeout ?? 60000,
  };

  const credential = (await navigator.credentials.create({
    publicKey,
  })) as PublicKeyCredential | null;

  if (!credential) {
    const cancelErr = new Error("Înregistrarea biometrică a fost anulată.");
    cancelErr.name = "NotAllowedError";
    throw cancelErr;
  }

  const response = credential.response as AuthenticatorAttestationResponse;
  const transports =
    typeof response.getTransports === "function"
      ? response.getTransports()
      : undefined;

  return {
    challenge: optionsFromServer.challenge,
    credentialId: arrayBufferToBase64Url(credential.rawId),
    clientDataJSON: arrayBufferToBase64Url(response.clientDataJSON),
    attestationObject: arrayBufferToBase64Url(response.attestationObject),
    transports,
  };
}

export interface PasskeyAuthenticationOptionsFromServer {
  challenge: string;
  rpId: string;
  allowCredentials?: Array<{
    id: string;
    type: "public-key";
    transports?: string[];
  }>;
  userVerification?: UserVerificationRequirement;
  timeout?: number;
}

export interface BrowserPasskeyAuthenticationResult {
  challenge: string;
  credentialId: string;
  rawId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
  userHandle: string | null;
}

export async function startBrowserPasskeyAuthentication(
  optionsFromServer: PasskeyAuthenticationOptionsFromServer,
  signal?: AbortSignal
): Promise<BrowserPasskeyAuthenticationResult> {
  if (!isWebAuthnSupported()) {
    throw new Error(
      "Acest browser sau dispozitiv nu suportă autentificarea biometrică WebAuthn Passkeys."
    );
  }

  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: base64UrlToArrayBuffer(optionsFromServer.challenge),
    rpId: optionsFromServer.rpId,
    allowCredentials: (optionsFromServer.allowCredentials || []).map((cred) => ({
      id: base64UrlToArrayBuffer(cred.id),
      type: "public-key" as const,
      transports: filterValidTransports(cred.transports),
    })),
    userVerification: optionsFromServer.userVerification ?? "preferred",
    timeout: optionsFromServer.timeout ?? 60000,
  };

  const credential = (await navigator.credentials.get({
    publicKey,
    ...(signal ? { signal } : {}),
  })) as PublicKeyCredential | null;

  if (!credential) {
    const cancelErr = new Error("Autentificarea biometrică a fost anulată.");
    cancelErr.name = "NotAllowedError";
    throw cancelErr;
  }

  const response = credential.response as AuthenticatorAssertionResponse;

  return {
    challenge: optionsFromServer.challenge,
    credentialId: arrayBufferToBase64Url(credential.rawId),
    rawId: arrayBufferToBase64Url(credential.rawId),
    clientDataJSON: arrayBufferToBase64Url(response.clientDataJSON),
    authenticatorData: arrayBufferToBase64Url(response.authenticatorData),
    signature: arrayBufferToBase64Url(response.signature),
    userHandle: response.userHandle
      ? arrayBufferToBase64Url(response.userHandle)
      : null,
  };
}

export function formatWebAuthnError(
  err: unknown,
  fallback = "Verificarea biometrică a eșuat."
): { cancelled: boolean; message: string } {
  const errName = String((err as { name?: string })?.name || "");
  const errMsg = String((err as { message?: string })?.message || "");

  if (
    errName === "NotAllowedError" ||
    errName === "AbortError" ||
    /NotAllowedError|The operation either timed out or was not allowed|user canceled|user cancelled|aborted/i.test(
      errMsg
    )
  ) {
    return {
      cancelled: true,
      message: "Verificarea biometrică a fost anulată.",
    };
  }

  if (errName === "InvalidStateError") {
    return {
      cancelled: false,
      message:
        "Acest dispozitiv are deja un Passkey activat pentru contul tău.",
    };
  }

  if (errName === "SecurityError") {
    return {
      cancelled: false,
      message:
        "Domeniul curent necesită conexiune HTTPS validă pentru Face ID / Touch ID.",
    };
  }

  return {
    cancelled: false,
    message: errMsg || fallback,
  };
}

/**
 * Strongly-typed accessor for `trpc.passkeysAndTeam` procedures.
 */
export interface PasskeysAndTeamTrpcFacade {
  beginPasskeyLogin: {
    useMutation: () => {
      mutateAsync: (input?: {
        email?: string;
      }) => Promise<PasskeyAuthenticationOptionsFromServer>;
      isPending: boolean;
    };
  };
  finishPasskeyLogin: {
    useMutation: () => {
      mutateAsync: (input: BrowserPasskeyAuthenticationResult) => Promise<{
        success: boolean;
        token: string;
        account: {
          id: number;
          email: string;
          role: string;
          tenantId: number | null;
        };
      }>;
      isPending: boolean;
    };
  };
  beginPasskeyRegistration: {
    useMutation: () => {
      mutateAsync: (input?: {
        deviceName?: string;
      }) => Promise<PasskeyRegistrationOptionsFromServer>;
      isPending: boolean;
    };
  };
  finishPasskeyRegistration: {
    useMutation: () => {
      mutateAsync: (
        input: BrowserPasskeyRegistrationResult & { deviceName?: string }
      ) => Promise<{
        success: boolean;
        id: number;
        credentialId: string;
      }>;
      isPending: boolean;
    };
  };
  listMyPasskeys: {
    useQuery: (
      input?: undefined,
      opts?: { enabled?: boolean }
    ) => {
      data: PasskeySummaryClient[] | undefined;
      isLoading: boolean;
      refetch: () => Promise<unknown>;
    };
  };
  deleteMyPasskey: {
    useMutation: () => {
      mutateAsync: (input: { id: number }) => Promise<{ success: true }>;
      isPending: boolean;
    };
  };
  getBiometricLockSettings: {
    useQuery: (
      input?: undefined,
      opts?: { enabled?: boolean }
    ) => {
      data: AccountBiometricLockStateClient | undefined;
      isLoading: boolean;
      refetch: () => Promise<unknown>;
    };
  };
  updateBiometricLockSettings: {
    useMutation: () => {
      mutateAsync: (input: {
        appLockEnabled?: boolean;
        appLockScope?: BiometricAppLockScope;
        reLockAfterSeconds?: number;
      }) => Promise<AccountBiometricLockStateClient>;
      isPending: boolean;
    };
  };
  beginBiometricUnlock: {
    useMutation: () => {
      mutateAsync: () => Promise<PasskeyAuthenticationOptionsFromServer>;
      isPending: boolean;
    };
  };
  finishBiometricUnlock: {
    useMutation: () => {
      mutateAsync: (input: BrowserPasskeyAuthenticationResult) => Promise<{
        success: true;
        deviceName: string;
        unlockedAt: string;
      }>;
      isPending: boolean;
    };
  };
  unlockWithPassword: {
    useMutation: () => {
      mutateAsync: (input: { password: string }) => Promise<{
        success: true;
        unlockedAt: string;
      }>;
      isPending: boolean;
    };
  };
  myPermissions: {
    useQuery: (
      input?: undefined,
      opts?: { enabled?: boolean }
    ) => {
      data: TeamPermissionsClient | undefined;
      isLoading: boolean;
      refetch: () => Promise<unknown>;
    };
  };
  listTeamMembers: {
    useQuery: (
      input?: undefined,
      opts?: { enabled?: boolean }
    ) => {
      data: TeamMemberClient[] | undefined;
      isLoading: boolean;
      refetch: () => Promise<unknown>;
    };
  };
  addTeamMember: {
    useMutation: () => {
      mutateAsync: (input: {
        email: string;
        displayName?: string;
        initialPassword?: string;
        teamRole: GranularTeamRole;
      }) => Promise<{
        membershipId: number;
        userId: number;
        email: string;
        accountCreated: boolean;
        teamRole: GranularTeamRole;
      }>;
      isPending: boolean;
    };
  };
  updateTeamMemberRole: {
    useMutation: () => {
      mutateAsync: (input: {
        membershipId: number;
        teamRole: GranularTeamRole;
        displayName?: string;
      }) => Promise<{ success: true; teamRole: GranularTeamRole }>;
      isPending: boolean;
    };
  };
  toggleTeamMemberActive: {
    useMutation: () => {
      mutateAsync: (input: {
        membershipId: number;
        isActive: boolean;
      }) => Promise<{ success: true; isActive: boolean }>;
      isPending: boolean;
    };
  };
}

export function getPasskeysAndTeamTrpc(
  trpcRoot: unknown
): PasskeysAndTeamTrpcFacade {
  return (trpcRoot as { passkeysAndTeam: PasskeysAndTeamTrpcFacade })
    .passkeysAndTeam;
}
