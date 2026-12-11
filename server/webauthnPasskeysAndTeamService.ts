import crypto from "node:crypto";
import { TRPCError } from "@trpc/server";
import { sql } from "drizzle-orm";
import { createAccount, getAccountByEmail, hashPassword } from "./auth";
import { isValidBidirectionalPair } from "./tenant";

// ============================================================================
// 1. PURE NODE:CRYPTO FIDO2 / WEBAUTHN ENGINE (ZERO EXTERNAL DEPENDENCIES)
// ============================================================================

/**
 * Encodes a Buffer or Uint8Array to RFC 4648 Base64URL without padding.
 */
export function toBase64Url(buf: Buffer | Uint8Array): string {
  return Buffer.from(buf)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/**
 * Decodes an RFC 4648 Base64URL (or standard Base64) string into a Buffer.
 */
export function fromBase64Url(str: string): Buffer {
  const raw = String(str || "").trim();
  if (!raw) return Buffer.alloc(0);
  const normalized = raw.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + "=".repeat(padLen), "base64");
}

function readCborArgument(
  buf: Buffer,
  offset: number,
  addInfo: number
): { arg: number | bigint; nextOffset: number; indefinite: boolean } {
  if (addInfo < 24) {
    return { arg: addInfo, nextOffset: offset, indefinite: false };
  }
  if (addInfo === 24) {
    if (offset + 1 > buf.length) {
      throw new Error("CBOR truncated 1-byte uint");
    }
    return { arg: buf.readUInt8(offset), nextOffset: offset + 1, indefinite: false };
  }
  if (addInfo === 25) {
    if (offset + 2 > buf.length) {
      throw new Error("CBOR truncated 2-byte uint");
    }
    return { arg: buf.readUInt16BE(offset), nextOffset: offset + 2, indefinite: false };
  }
  if (addInfo === 26) {
    if (offset + 4 > buf.length) {
      throw new Error("CBOR truncated 4-byte uint");
    }
    return { arg: buf.readUInt32BE(offset), nextOffset: offset + 4, indefinite: false };
  }
  if (addInfo === 27) {
    if (offset + 8 > buf.length) {
      throw new Error("CBOR truncated 8-byte uint");
    }
    const big = buf.readBigUInt64BE(offset);
    const val =
      big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
    return { arg: val, nextOffset: offset + 8, indefinite: false };
  }
  if (addInfo === 31) {
    return { arg: 0, nextOffset: offset, indefinite: true };
  }
  throw new Error(`CBOR unsupported additional info: ${addInfo}`);
}

function decodeHalfFloat(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exp = (bits >> 10) & 0x1f;
  const frac = bits & 0x03ff;
  if (exp === 0) {
    return sign * Math.pow(2, -14) * (frac / 1024);
  }
  if (exp === 0x1f) {
    return frac ? NaN : sign * Infinity;
  }
  return sign * Math.pow(2, exp - 15) * (1 + frac / 1024);
}

/**
 * Self-contained RFC 8949 CBOR decoder returning the first decoded item and the
 * byte offset immediately following it (essential for COSE_Key inside authData).
 * Maps are decoded into `Map<any, any>` to preserve integer COSE keys (1, 3, -1, -2, -3)
 * alongside text keys ("fmt", "authData", "attStmt").
 */
export function decodeCborFirst(
  buf: Buffer,
  startOffset = 0,
  depth = 0
): { value: any; offset: number } {
  if (!Buffer.isBuffer(buf)) {
    buf = Buffer.from(buf);
  }
  if (depth > 32) {
    throw new Error("CBOR maximum nesting depth exceeded");
  }
  if (startOffset < 0 || startOffset >= buf.length) {
    throw new Error("CBOR unexpected end of buffer");
  }

  const initialByte = buf.readUInt8(startOffset);
  const majorType = initialByte >> 5;
  const addInfo = initialByte & 0x1f;
  let cursor = startOffset + 1;

  // Major type 7: simple values & floats
  if (majorType === 7) {
    if (addInfo === 20) return { value: false, offset: cursor };
    if (addInfo === 21) return { value: true, offset: cursor };
    if (addInfo === 22) return { value: null, offset: cursor };
    if (addInfo === 23) return { value: undefined, offset: cursor };
    if (addInfo === 24) {
      if (cursor + 1 > buf.length) throw new Error("CBOR truncated simple value");
      return { value: buf.readUInt8(cursor), offset: cursor + 1 };
    }
    if (addInfo === 25) {
      if (cursor + 2 > buf.length) throw new Error("CBOR truncated float16");
      return { value: decodeHalfFloat(buf.readUInt16BE(cursor)), offset: cursor + 2 };
    }
    if (addInfo === 26) {
      if (cursor + 4 > buf.length) throw new Error("CBOR truncated float32");
      return { value: buf.readFloatBE(cursor), offset: cursor + 4 };
    }
    if (addInfo === 27) {
      if (cursor + 8 > buf.length) throw new Error("CBOR truncated float64");
      return { value: buf.readDoubleBE(cursor), offset: cursor + 8 };
    }
    throw new Error(`CBOR unsupported simple/float info: ${addInfo}`);
  }

  const { arg, nextOffset, indefinite } = readCborArgument(buf, cursor, addInfo);
  cursor = nextOffset;

  switch (majorType) {
    case 0: {
      // Unsigned integer
      return { value: arg, offset: cursor };
    }
    case 1: {
      // Negative integer (-1 - n)
      if (typeof arg === "bigint") {
        const neg = -1n - arg;
        const asNum =
          neg >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(neg) : neg;
        return { value: asNum, offset: cursor };
      }
      return { value: -1 - arg, offset: cursor };
    }
    case 2: {
      // Byte string -> Buffer
      if (indefinite) {
        const chunks: Buffer[] = [];
        while (true) {
          if (cursor >= buf.length) throw new Error("CBOR unterminated byte string");
          if (buf[cursor] === 0xff) {
            cursor += 1;
            break;
          }
          const part = decodeCborFirst(buf, cursor, depth + 1);
          if (!Buffer.isBuffer(part.value)) {
            throw new Error("CBOR invalid chunk in indefinite byte string");
          }
          chunks.push(part.value);
          cursor = part.offset;
        }
        return { value: Buffer.concat(chunks), offset: cursor };
      }
      const len = Number(arg);
      if (!Number.isSafeInteger(len) || len < 0 || cursor + len > buf.length) {
        throw new Error("CBOR byte string length out of bounds");
      }
      return {
        value: Buffer.from(buf.subarray(cursor, cursor + len)),
        offset: cursor + len,
      };
    }
    case 3: {
      // UTF-8 text string
      if (indefinite) {
        const parts: string[] = [];
        while (true) {
          if (cursor >= buf.length) throw new Error("CBOR unterminated text string");
          if (buf[cursor] === 0xff) {
            cursor += 1;
            break;
          }
          const part = decodeCborFirst(buf, cursor, depth + 1);
          if (typeof part.value !== "string") {
            throw new Error("CBOR invalid chunk in indefinite text string");
          }
          parts.push(part.value);
          cursor = part.offset;
        }
        return { value: parts.join(""), offset: cursor };
      }
      const len = Number(arg);
      if (!Number.isSafeInteger(len) || len < 0 || cursor + len > buf.length) {
        throw new Error("CBOR text string length out of bounds");
      }
      return {
        value: buf.subarray(cursor, cursor + len).toString("utf8"),
        offset: cursor + len,
      };
    }
    case 4: {
      // Array
      const arr: any[] = [];
      if (indefinite) {
        while (true) {
          if (cursor >= buf.length) throw new Error("CBOR unterminated array");
          if (buf[cursor] === 0xff) {
            cursor += 1;
            break;
          }
          const item = decodeCborFirst(buf, cursor, depth + 1);
          arr.push(item.value);
          cursor = item.offset;
        }
        return { value: arr, offset: cursor };
      }
      const count = Number(arg);
      if (!Number.isSafeInteger(count) || count < 0 || count > 65536) {
        throw new Error("CBOR array length invalid");
      }
      for (let i = 0; i < count; i++) {
        const item = decodeCborFirst(buf, cursor, depth + 1);
        arr.push(item.value);
        cursor = item.offset;
      }
      return { value: arr, offset: cursor };
    }
    case 5: {
      // Map -> Map<any, any>
      const map = new Map<any, any>();
      if (indefinite) {
        while (true) {
          if (cursor >= buf.length) throw new Error("CBOR unterminated map");
          if (buf[cursor] === 0xff) {
            cursor += 1;
            break;
          }
          const k = decodeCborFirst(buf, cursor, depth + 1);
          const v = decodeCborFirst(buf, k.offset, depth + 1);
          map.set(k.value, v.value);
          cursor = v.offset;
        }
        return { value: map, offset: cursor };
      }
      const count = Number(arg);
      if (!Number.isSafeInteger(count) || count < 0 || count > 65536) {
        throw new Error("CBOR map length invalid");
      }
      for (let i = 0; i < count; i++) {
        const k = decodeCborFirst(buf, cursor, depth + 1);
        const v = decodeCborFirst(buf, k.offset, depth + 1);
        map.set(k.value, v.value);
        cursor = v.offset;
      }
      return { value: map, offset: cursor };
    }
    case 6: {
      // Semantic tag -> unwrap tagged value
      return decodeCborFirst(buf, cursor, depth + 1);
    }
    default:
      throw new Error(`CBOR unknown major type: ${majorType}`);
  }
}

/**
 * Converts a COSE_Key (Buffer or decoded CBOR Map) into an SPKI PEM public key
 * using pure Node.js `node:crypto` JWK import.
 * Supports ES256 (kty=2, alg=-7, crv=1 P-256) and RS256 (kty=3, alg=-257).
 */
export function cosePublicKeyToPem(coseInput: Buffer | Map<any, any>): {
  publicKeyPem: string;
  coseAlg: number;
} {
  const coseMap: Map<any, any> =
    coseInput instanceof Map
      ? coseInput
      : decodeCborFirst(Buffer.from(coseInput)).value;

  if (!(coseMap instanceof Map)) {
    throw new Error("Invalid COSE public key structure (expected CBOR Map)");
  }

  const kty = coseMap.get(1);
  const alg = coseMap.get(3);

  // EC2 (ES256 / P-256)
  if (kty === 2) {
    const crv = coseMap.get(-1);
    const x = coseMap.get(-2);
    const y = coseMap.get(-3);
    const effectiveAlg = typeof alg === "number" ? alg : -7;
    if (effectiveAlg !== -7 || crv !== 1) {
      throw new Error(
        `Unsupported EC2 COSE key parameters (alg=${String(alg)}, crv=${String(crv)})`
      );
    }
    if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) {
      throw new Error("Invalid P-256 coordinate length in COSE public key");
    }
    const jwk: crypto.JsonWebKey = {
      kty: "EC",
      crv: "P-256",
      x: toBase64Url(x),
      y: toBase64Url(y),
    };
    const keyObject = crypto.createPublicKey({ key: jwk, format: "jwk" });
    const publicKeyPem = keyObject
      .export({ type: "spki", format: "pem" })
      .toString();
    return { publicKeyPem, coseAlg: -7 };
  }

  // RSA (RS256)
  if (kty === 3) {
    const n = coseMap.get(-1);
    const e = coseMap.get(-2);
    const effectiveAlg = typeof alg === "number" ? alg : -257;
    if (effectiveAlg !== -257) {
      throw new Error(`Unsupported RSA COSE algorithm: ${String(alg)}`);
    }
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 64 || e.length < 1) {
      throw new Error("Invalid RSA modulus/exponent in COSE public key");
    }
    const jwk: crypto.JsonWebKey = {
      kty: "RSA",
      n: toBase64Url(n),
      e: toBase64Url(e),
    };
    const keyObject = crypto.createPublicKey({ key: jwk, format: "jwk" });
    const publicKeyPem = keyObject
      .export({ type: "spki", format: "pem" })
      .toString();
    return { publicKeyPem, coseAlg: -257 };
  }

  throw new Error(`Unsupported COSE key type (kty=${String(kty)}, alg=${String(alg)})`);
}

export interface ParsedAuthenticatorData {
  rpIdHash: Buffer;
  flags: number;
  userPresent: boolean;
  userVerified: boolean;
  backupEligible: boolean;
  backupState: boolean;
  attestedCredentialDataIncluded: boolean;
  extensionDataIncluded: boolean;
  signCount: number;
  aaguid?: Buffer;
  credentialId?: Buffer;
  cosePublicKeyBytes?: Buffer;
  publicKeyPem?: string;
  coseAlg?: number;
}

/**
 * Parses WebAuthn `authenticatorData` binary structure per W3C WebAuthn §6.1.
 */
export function parseAuthenticatorData(authData: Buffer): ParsedAuthenticatorData {
  if (!Buffer.isBuffer(authData)) {
    authData = Buffer.from(authData);
  }
  if (authData.length < 37) {
    throw new Error("Authenticator data is shorter than minimum 37 bytes");
  }

  const rpIdHash = Buffer.from(authData.subarray(0, 32));
  const flags = authData.readUInt8(32);
  const userPresent = (flags & 0x01) !== 0;
  const userVerified = (flags & 0x04) !== 0;
  const backupEligible = (flags & 0x08) !== 0;
  const backupState = (flags & 0x10) !== 0;
  const attestedCredentialDataIncluded = (flags & 0x40) !== 0;
  const extensionDataIncluded = (flags & 0x80) !== 0;
  const signCount = authData.readUInt32BE(33);

  if (!attestedCredentialDataIncluded) {
    return {
      rpIdHash,
      flags,
      userPresent,
      userVerified,
      backupEligible,
      backupState,
      attestedCredentialDataIncluded,
      extensionDataIncluded,
      signCount,
    };
  }

  if (authData.length < 55) {
    throw new Error("Attested credential data header truncated");
  }

  const aaguid = Buffer.from(authData.subarray(37, 53));
  const credIdLen = authData.readUInt16BE(53);
  const credEnd = 55 + credIdLen;
  if (credIdLen <= 0 || authData.length <= credEnd) {
    throw new Error("Credential ID or COSE public key truncated in authData");
  }

  const credentialId = Buffer.from(authData.subarray(55, credEnd));
  const decodedCose = decodeCborFirst(authData, credEnd);
  const cosePublicKeyBytes = Buffer.from(
    authData.subarray(credEnd, decodedCose.offset)
  );
  const { publicKeyPem, coseAlg } = cosePublicKeyToPem(decodedCose.value);

  return {
    rpIdHash,
    flags,
    userPresent,
    userVerified,
    backupEligible,
    backupState,
    attestedCredentialDataIncluded,
    extensionDataIncluded,
    signCount,
    aaguid,
    credentialId,
    cosePublicKeyBytes,
    publicKeyPem,
    coseAlg,
  };
}

/**
 * Safely resolves WebAuthn Relying Party ID (`rpId`) and `origin` from an incoming HTTP request.
 */
export function resolveWebAuthnRpFromRequest(req: any): {
  rpId: string;
  origin: string;
  rpName: string;
} {
  const rpName = "SmartInvoice SPV";
  const rawOriginHeader = String(req?.headers?.origin || "").trim();
  const rawRefererHeader = String(req?.headers?.referer || "").trim();

  let candidateUrl = "";
  if (rawOriginHeader && rawOriginHeader !== "null") {
    candidateUrl = rawOriginHeader;
  } else if (rawRefererHeader) {
    try {
      candidateUrl = new URL(rawRefererHeader).origin;
    } catch {}
  }

  if (!candidateUrl) {
    const fwdProto = String(req?.headers?.["x-forwarded-proto"] || "")
      .split(",")[0]
      .trim()
      .toLowerCase();
    const fwdHost = String(
      req?.headers?.["x-forwarded-host"] || req?.headers?.host || ""
    )
      .split(",")[0]
      .trim();

    if (fwdHost) {
      const hostOnly = fwdHost.split(":")[0].toLowerCase();
      const isLocal =
        hostOnly === "localhost" ||
        hostOnly.endsWith(".localhost") ||
        hostOnly === "127.0.0.1" ||
        hostOnly === "[::1]" ||
        hostOnly === "::1";
      const proto =
        fwdProto === "https" || (!isLocal && req?.protocol !== "http")
          ? "https"
          : req?.protocol === "https"
          ? "https"
          : "http";
      candidateUrl = `${proto}://${fwdHost}`;
    } else {
      candidateUrl = process.env.APP_URL || "http://localhost:3000";
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Originea cererii WebAuthn este invalidă.",
    });
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const isLocalHost =
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "127.0.0.1" ||
    hostname === "::1";

  if (!isLocalHost && parsed.protocol !== "https:") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Apple Passkeys (Face ID / Touch ID) necesită o conexiune securizată HTTPS.",
    });
  }

  return {
    rpId: hostname,
    origin: parsed.origin,
    rpName,
  };
}

function timingSafeStringMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(String(a), "utf8");
  const bufB = Buffer.from(String(b), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizeChallengeB64Url(raw: string): string {
  return toBase64Url(fromBase64Url(raw));
}

/**
 * Cryptographically verifies a WebAuthn Registration (`navigator.credentials.create`) response.
 */
export function verifyPasskeyRegistrationResponse(params: {
  clientDataJSON: string | Buffer;
  attestationObject: string | Buffer;
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRpId: string;
  requireUserVerification?: boolean;
}): {
  verified: true;
  credentialId: string;
  publicKeyPem: string;
  coseAlg: number;
  signCount: number;
  userVerified: boolean;
  backupEligible: boolean;
  backupState: boolean;
} {
  const clientDataBytes = Buffer.isBuffer(params.clientDataJSON)
    ? params.clientDataJSON
    : fromBase64Url(params.clientDataJSON);

  let clientData: any;
  try {
    clientData = JSON.parse(clientDataBytes.toString("utf8"));
  } catch {
    throw new Error("clientDataJSON invalid la înregistrarea Passkey.");
  }

  if (clientData?.type !== "webauthn.create") {
    throw new Error("Tipul operațiunii WebAuthn trebuie să fie webauthn.create.");
  }

  if (clientData?.crossOrigin === true) {
    throw new Error("Înregistrarea Passkey din iframe cross-origin nu este permisă.");
  }

  const receivedChallenge = normalizeChallengeB64Url(String(clientData?.challenge || ""));
  const expectedChallenge = normalizeChallengeB64Url(params.expectedChallenge);
  if (!receivedChallenge || !timingSafeStringMatch(receivedChallenge, expectedChallenge)) {
    throw new Error("Challenge-ul criptografic WebAuthn nu corespunde.");
  }

  if (String(clientData?.origin || "") !== params.expectedOrigin) {
    throw new Error(
      `Originea WebAuthn (${String(clientData?.origin || "")}) nu corespunde cu ${params.expectedOrigin}.`
    );
  }

  const attestationBytes = Buffer.isBuffer(params.attestationObject)
    ? params.attestationObject
    : fromBase64Url(params.attestationObject);

  const { value: attMap } = decodeCborFirst(attestationBytes);
  const authData: Buffer | undefined =
    attMap instanceof Map ? attMap.get("authData") : attMap?.authData;

  if (!Buffer.isBuffer(authData)) {
    throw new Error("Obiectul attestationObject nu conține authData valid.");
  }

  const parsedAuth = parseAuthenticatorData(authData);

  const expectedRpIdHash = crypto
    .createHash("sha256")
    .update(params.expectedRpId, "utf8")
    .digest();

  if (
    parsedAuth.rpIdHash.length !== 32 ||
    !crypto.timingSafeEqual(parsedAuth.rpIdHash, expectedRpIdHash)
  ) {
    throw new Error("Hash-ul domeniului RP ID nu corespunde.");
  }

  if (!parsedAuth.userPresent) {
    throw new Error("Prezența utilizatorului (UP) nu a fost confirmată de dispozitiv.");
  }

  if (params.requireUserVerification && !parsedAuth.userVerified) {
    throw new Error("Verificarea biometrică (UV) nu a fost confirmată.");
  }

  if (
    !parsedAuth.attestedCredentialDataIncluded ||
    !parsedAuth.credentialId ||
    !parsedAuth.publicKeyPem
  ) {
    throw new Error("Cheia publică Passkey lipsește din răspunsul dispozitivului.");
  }

  return {
    verified: true,
    credentialId: toBase64Url(parsedAuth.credentialId),
    publicKeyPem: parsedAuth.publicKeyPem,
    coseAlg: parsedAuth.coseAlg ?? -7,
    signCount: parsedAuth.signCount,
    userVerified: parsedAuth.userVerified,
    backupEligible: parsedAuth.backupEligible,
    backupState: parsedAuth.backupState,
  };
}

/**
 * Cryptographically verifies a WebAuthn Assertion (`navigator.credentials.get`) response
 * using pure Node.js `crypto.verify("sha256", ...)` and enforces cloned-authenticator signCount checks.
 */
export function verifyPasskeyAuthenticationResponse(params: {
  clientDataJSON: string | Buffer;
  authenticatorData: string | Buffer;
  signature: string | Buffer;
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRpId: string;
  publicKeyPem: string;
  coseAlg?: number;
  storedSignCount: number;
  requireUserVerification?: boolean;
}): {
  verified: true;
  newSignCount: number;
  userVerified: boolean;
} {
  const clientDataBytes = Buffer.isBuffer(params.clientDataJSON)
    ? params.clientDataJSON
    : fromBase64Url(params.clientDataJSON);

  let clientData: any;
  try {
    clientData = JSON.parse(clientDataBytes.toString("utf8"));
  } catch {
    throw new Error("clientDataJSON invalid la autentificarea Passkey.");
  }

  if (clientData?.type !== "webauthn.get") {
    throw new Error("Tipul operațiunii WebAuthn trebuie să fie webauthn.get.");
  }

  if (clientData?.crossOrigin === true) {
    throw new Error("Autentificarea Passkey din iframe cross-origin nu este permisă.");
  }

  const receivedChallenge = normalizeChallengeB64Url(String(clientData?.challenge || ""));
  const expectedChallenge = normalizeChallengeB64Url(params.expectedChallenge);
  if (!receivedChallenge || !timingSafeStringMatch(receivedChallenge, expectedChallenge)) {
    throw new Error("Challenge-ul criptografic WebAuthn nu corespunde.");
  }

  if (String(clientData?.origin || "") !== params.expectedOrigin) {
    throw new Error(
      `Originea WebAuthn (${String(clientData?.origin || "")}) nu corespunde cu ${params.expectedOrigin}.`
    );
  }

  const authDataBytes = Buffer.isBuffer(params.authenticatorData)
    ? params.authenticatorData
    : fromBase64Url(params.authenticatorData);

  const parsedAuth = parseAuthenticatorData(authDataBytes);

  const expectedRpIdHash = crypto
    .createHash("sha256")
    .update(params.expectedRpId, "utf8")
    .digest();

  if (
    parsedAuth.rpIdHash.length !== 32 ||
    !crypto.timingSafeEqual(parsedAuth.rpIdHash, expectedRpIdHash)
  ) {
    throw new Error("Hash-ul domeniului RP ID nu corespunde.");
  }

  if (!parsedAuth.userPresent) {
    throw new Error("Prezența utilizatorului (UP) nu a fost confirmată de dispozitiv.");
  }

  if (params.requireUserVerification && !parsedAuth.userVerified) {
    throw new Error("Verificarea biometrică (UV) nu a fost confirmată.");
  }

  const signatureBytes = Buffer.isBuffer(params.signature)
    ? params.signature
    : fromBase64Url(params.signature);

  if (signatureBytes.length === 0) {
    throw new Error("Semnătura criptografică Passkey lipsește.");
  }

  const clientDataHash = crypto
    .createHash("sha256")
    .update(clientDataBytes)
    .digest();
  const signedData = Buffer.concat([authDataBytes, clientDataHash]);

  const isSignatureValid = crypto.verify(
    "sha256",
    signedData,
    params.publicKeyPem,
    signatureBytes
  );

  if (!isSignatureValid) {
    throw new Error("Semnătura criptografică Passkey este invalidă.");
  }

  const prevCount = Number(params.storedSignCount) || 0;
  const nextCount = Number(parsedAuth.signCount) || 0;
  if (prevCount > 0 || nextCount > 0) {
    if (nextCount <= prevCount) {
      throw new Error(
        "Contorul de semnătură Passkey (signCount) este invalid — posibil autentificator clonat."
      );
    }
  }

  return {
    verified: true,
    newSignCount: nextCount,
    userVerified: parsedAuth.userVerified,
  };
}

// ============================================================================
// 2. DATABASE SCHEMA & GRANULAR TEAM RBAC PER COMPANY (tenantId)
// ============================================================================

export type GranularTeamRole = "admin" | "facturare" | "gestiune" | "contabil";
export type TeamRole = GranularTeamRole;

export const GRANULAR_TEAM_ROLES: readonly GranularTeamRole[] = [
  "admin",
  "facturare",
  "gestiune",
  "contabil",
] as const;

export interface TeamPermissions {
  teamRole: GranularTeamRole;
  canViewBankingAndBalances: boolean;
  canViewManagerialPnl: boolean;
  canManageTeamAndSecurity: boolean;
  canEditInvoices: boolean;
  canEditGestiune: boolean;
  canScanReceipts: boolean;
}

const ensuredWebAuthnDbs = new WeakSet<object>();

function unwrapRows<T = any>(result: any): T[] {
  if (!result) return [];
  if (Array.isArray(result)) {
    return (Array.isArray(result[0]) ? result[0] : result) as T[];
  }
  if (Array.isArray(result.rows)) {
    return result.rows as T[];
  }
  return [];
}

function unwrapInsertId(result: any): number {
  if (!result) return 0;
  const header = Array.isArray(result) ? result[0] : result;
  return Number(header?.insertId || 0);
}

/**
 * Idempotently creates `webauthnCredentials`, `webauthnChallenges`, and adds
 * `teamRole` + `displayName` columns onto `userTenants`.
 */
export async function ensureWebAuthnAndTeamTables(db: any): Promise<void> {
  if (!db) return;
  if (typeof db === "object" && ensuredWebAuthnDbs.has(db)) return;

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS webauthnCredentials (
      id INT AUTO_INCREMENT PRIMARY KEY,
      accountId INT NOT NULL,
      credentialId VARCHAR(512) NOT NULL UNIQUE,
      publicKeyPem TEXT NOT NULL,
      coseAlg INT NOT NULL DEFAULT -7,
      signCount BIGINT NOT NULL DEFAULT 0,
      deviceName VARCHAR(160) NOT NULL DEFAULT 'Apple Passkey',
      transports VARCHAR(160) NULL,
      lastUsedAt TIMESTAMP NULL,
      createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_webauthn_acc (accountId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS webauthnChallenges (
      id INT AUTO_INCREMENT PRIMARY KEY,
      challenge VARCHAR(128) NOT NULL UNIQUE,
      accountId INT NULL,
      purpose VARCHAR(24) NOT NULL,
      rpId VARCHAR(255) NOT NULL,
      origin VARCHAR(255) NOT NULL,
      expiresAt BIGINT NOT NULL,
      createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_webauthn_chal_exp (expiresAt)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS webauthnAccountPrefs (
      accountId INT PRIMARY KEY,
      appLockEnabled TINYINT(1) NOT NULL DEFAULT 1,
      appLockScope VARCHAR(24) NOT NULL DEFAULT 'mobile_pwa',
      reLockAfterSeconds INT NOT NULL DEFAULT 15,
      updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  try {
    await db.execute(
      sql`ALTER TABLE userTenants ADD COLUMN teamRole VARCHAR(32) NULL DEFAULT NULL`
    );
  } catch {
    // Column already exists
  }

  try {
    await db.execute(
      sql`ALTER TABLE userTenants ADD COLUMN displayName VARCHAR(160) NULL DEFAULT NULL`
    );
  } catch {
    // Column already exists
  }

  if (typeof db === "object") {
    ensuredWebAuthnDbs.add(db);
  }
}

export function mapTeamRoleToDbRole(
  teamRole: GranularTeamRole
): "admin" | "user" | "viewer" {
  switch (teamRole) {
    case "admin":
      return "admin";
    case "facturare":
    case "gestiune":
      return "user";
    case "contabil":
      return "viewer";
  }
}

/**
 * Resolves the canonical `GranularTeamRole` for a `userTenants` row.
 * CRITICAL: `superadmin` accounts AND any existing `userTenants` row where
 * `teamRole IS NULL` or `role IN ('superadmin', 'admin')` resolve to `"admin"`
 * so no existing user ever loses access.
 */
export function normalizeEffectiveTeamRole(
  dbRole?: string | null,
  rawTeamRole?: string | null,
  accountRole?: string | null
): GranularTeamRole {
  if (
    accountRole === "superadmin" ||
    dbRole === "superadmin" ||
    dbRole === "admin"
  ) {
    return "admin";
  }
  const cleaned = String(rawTeamRole || "")
    .trim()
    .toLowerCase();
  if (!cleaned) {
    return "admin";
  }
  if (
    cleaned === "admin" ||
    cleaned === "facturare" ||
    cleaned === "gestiune" ||
    cleaned === "contabil"
  ) {
    return cleaned;
  }
  return "admin";
}

/**
 * Computes the granular permission matrix for a given `GranularTeamRole`.
 */
export function computePermissionsForTeamRole(
  teamRole: GranularTeamRole,
  isSuperadmin = false
): TeamPermissions {
  if (isSuperadmin || teamRole === "admin") {
    return {
      teamRole: "admin",
      canViewBankingAndBalances: true,
      canViewManagerialPnl: true,
      canManageTeamAndSecurity: true,
      canEditInvoices: true,
      canEditGestiune: true,
      canScanReceipts: true,
    };
  }

  switch (teamRole) {
    case "facturare":
      return {
        teamRole: "facturare",
        canViewBankingAndBalances: false,
        canViewManagerialPnl: false,
        canManageTeamAndSecurity: false,
        canEditInvoices: true,
        canEditGestiune: false,
        canScanReceipts: true,
      };
    case "gestiune":
      return {
        teamRole: "gestiune",
        canViewBankingAndBalances: false,
        canViewManagerialPnl: false,
        canManageTeamAndSecurity: false,
        canEditInvoices: false,
        canEditGestiune: true,
        canScanReceipts: true,
      };
    case "contabil":
      return {
        teamRole: "contabil",
        canViewBankingAndBalances: true,
        canViewManagerialPnl: true,
        canManageTeamAndSecurity: false,
        canEditInvoices: false,
        canEditGestiune: false,
        canScanReceipts: false,
      };
  }
}

/**
 * Resolves the active user's granular team permissions on their current `tenantId`
 * (including bidirectional PF <-> PJ paired workspaces).
 */
export async function resolveUserTeamPermissions(
  db: any,
  user: {
    id: number;
    accountId?: number;
    role?: string | null;
    tenantId?: number | null;
  } | null
): Promise<TeamPermissions> {
  if (!user) {
    return {
      teamRole: "contabil",
      canViewBankingAndBalances: false,
      canViewManagerialPnl: false,
      canManageTeamAndSecurity: false,
      canEditInvoices: false,
      canEditGestiune: false,
      canScanReceipts: false,
    };
  }

  if (user.role === "superadmin") {
    return computePermissionsForTeamRole("admin", true);
  }

  const effectiveUserId = Number(user.accountId || user.id);
  const activeTenantId = Number(user.tenantId || 0);

  if (!db || !activeTenantId || !effectiveUserId) {
    return computePermissionsForTeamRole("admin");
  }

  await ensureWebAuthnAndTeamTables(db);

  const directRows = unwrapRows<{
    id: number;
    tenantId: number;
    role: string;
    teamRole: string | null;
  }>(
    await db.execute(sql`
      SELECT id, tenantId, role, teamRole
      FROM userTenants
      WHERE userId = ${effectiveUserId}
        AND tenantId = ${activeTenantId}
        AND isActive = 1
      ORDER BY id ASC
      LIMIT 1
    `)
  );

  if (directRows.length > 0) {
    const m = directRows[0];
    const effectiveRole = normalizeEffectiveTeamRole(
      m.role,
      m.teamRole,
      user.role
    );
    return computePermissionsForTeamRole(effectiveRole, false);
  }

  // Fallback for valid bidirectional PF <-> PJ paired workspace
  const allUserRows = unwrapRows<{
    id: number;
    tenantId: number;
    role: string;
    teamRole: string | null;
  }>(
    await db.execute(sql`
      SELECT id, tenantId, role, teamRole
      FROM userTenants
      WHERE userId = ${effectiveUserId}
        AND isActive = 1
      ORDER BY id ASC
    `)
  );

  for (const candidate of allUserRows) {
    if (await isValidBidirectionalPair(db, candidate.tenantId, activeTenantId)) {
      const effectiveRole = normalizeEffectiveTeamRole(
        candidate.role,
        candidate.teamRole,
        user.role
      );
      return computePermissionsForTeamRole(effectiveRole, false);
    }
  }

  return {
    teamRole: "contabil",
    canViewBankingAndBalances: false,
    canViewManagerialPnl: false,
    canManageTeamAndSecurity: false,
    canEditInvoices: false,
    canEditGestiune: false,
    canScanReceipts: false,
  };
}

/**
 * Guard helper for PSD2 Banking balances, bank statements, payment batches, and Managerial P&L routes.
 */
export async function assertBankingAndPnlAccess(ctx: any): Promise<void> {
  if (!ctx?.user) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "Neautentificat.",
    });
  }
  if (ctx.user.role === "superadmin") {
    return;
  }
  let db = ctx.db;
  if (!db) {
    const { getDb } = await import("./db");
    db = await getDb();
  }
  const perms = await resolveUserTeamPermissions(db, ctx.user);
  if (!perms.canViewBankingAndBalances) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Rolul tău pe această firmă nu include acces la soldurile bancare PSD2, extrase de cont sau P&L managerial.",
    });
  }
}

// ============================================================================
// 3. WEBAUTHN CREDENTIALS & SINGLE-USE CHALLENGES PERSISTENCE
// ============================================================================

export interface StoredPasskeySummary {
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

export interface StoredPasskeyRecord extends StoredPasskeySummary {
  publicKeyPem: string;
}

function parseTransportsColumn(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function createWebAuthnChallenge(
  db: any,
  params: {
    accountId: number | null;
    purpose: "register" | "authenticate";
    rpId: string;
    origin: string;
    ttlMs?: number;
  }
): Promise<{
  challenge: string;
  rpId: string;
  origin: string;
  expiresAt: number;
}> {
  if (!db) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Baza de date nu este disponibilă.",
    });
  }
  await ensureWebAuthnAndTeamTables(db);

  const now = Date.now();
  try {
    await db.execute(
      sql`DELETE FROM webauthnChallenges WHERE expiresAt < ${now}`
    );
  } catch {}

  const challenge = toBase64Url(crypto.randomBytes(32));
  const expiresAt = now + (params.ttlMs ?? 5 * 60 * 1000);

  await db.execute(sql`
    INSERT INTO webauthnChallenges (challenge, accountId, purpose, rpId, origin, expiresAt)
    VALUES (${challenge}, ${params.accountId}, ${params.purpose}, ${params.rpId}, ${params.origin}, ${expiresAt})
  `);

  return {
    challenge,
    rpId: params.rpId,
    origin: params.origin,
    expiresAt,
  };
}

export async function consumeWebAuthnChallenge(
  db: any,
  params: {
    challenge: string;
    purpose: "register" | "authenticate";
    expectedAccountId?: number | null;
  }
): Promise<{
  challenge: string;
  accountId: number | null;
  rpId: string;
  origin: string;
}> {
  if (!db) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Baza de date nu este disponibilă.",
    });
  }
  await ensureWebAuthnAndTeamTables(db);

  const normalized = normalizeChallengeB64Url(params.challenge);
  const rows = unwrapRows<{
    id: number;
    challenge: string;
    accountId: number | null;
    purpose: string;
    rpId: string;
    origin: string;
    expiresAt: number | string;
  }>(
    await db.execute(sql`
      SELECT id, challenge, accountId, purpose, rpId, origin, expiresAt
      FROM webauthnChallenges
      WHERE challenge = ${normalized}
        AND purpose = ${params.purpose}
      LIMIT 1
    `)
  );

  if (rows.length === 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Sesiunea Face ID / Touch ID este invalidă sau a fost deja utilizată. Încearcă din nou.",
    });
  }

  const row = rows[0];
  // Strictly single-use: delete immediately before any further check
  await db.execute(sql`DELETE FROM webauthnChallenges WHERE id = ${row.id}`);

  if (Number(row.expiresAt) < Date.now()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Sesiunea Face ID / Touch ID a expirat. Te rugăm să încerci din nou.",
    });
  }

  if (
    params.expectedAccountId != null &&
    row.accountId != null &&
    Number(row.accountId) !== Number(params.expectedAccountId)
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Provocarea criptografică nu aparține contului curent.",
    });
  }

  return {
    challenge: String(row.challenge),
    accountId: row.accountId != null ? Number(row.accountId) : null,
    rpId: String(row.rpId),
    origin: String(row.origin),
  };
}

export async function listAccountPasskeys(
  db: any,
  accountId: number
): Promise<StoredPasskeySummary[]> {
  if (!db || !accountId) return [];
  await ensureWebAuthnAndTeamTables(db);

  const rows = unwrapRows<any>(
    await db.execute(sql`
      SELECT id, accountId, credentialId, coseAlg, signCount, deviceName, transports, lastUsedAt, createdAt
      FROM webauthnCredentials
      WHERE accountId = ${accountId}
      ORDER BY createdAt DESC, id DESC
    `)
  );

  return rows.map((r) => ({
    id: Number(r.id),
    accountId: Number(r.accountId),
    credentialId: String(r.credentialId),
    coseAlg: Number(r.coseAlg ?? -7),
    signCount: Number(r.signCount ?? 0),
    deviceName: String(r.deviceName || "Apple Passkey"),
    transports: parseTransportsColumn(r.transports),
    lastUsedAt: r.lastUsedAt ? new Date(r.lastUsedAt).toISOString() : null,
    createdAt: r.createdAt
      ? new Date(r.createdAt).toISOString()
      : new Date().toISOString(),
  }));
}

export async function getPasskeyByCredentialId(
  db: any,
  credentialId: string
): Promise<StoredPasskeyRecord | null> {
  if (!db || !credentialId) return null;
  await ensureWebAuthnAndTeamTables(db);

  const normalizedId = toBase64Url(fromBase64Url(credentialId));
  const rows = unwrapRows<any>(
    await db.execute(sql`
      SELECT id, accountId, credentialId, publicKeyPem, coseAlg, signCount, deviceName, transports, lastUsedAt, createdAt
      FROM webauthnCredentials
      WHERE credentialId = ${normalizedId}
      LIMIT 1
    `)
  );

  if (rows.length === 0) return null;
  const r = rows[0];
  return {
    id: Number(r.id),
    accountId: Number(r.accountId),
    credentialId: String(r.credentialId),
    publicKeyPem: String(r.publicKeyPem),
    coseAlg: Number(r.coseAlg ?? -7),
    signCount: Number(r.signCount ?? 0),
    deviceName: String(r.deviceName || "Apple Passkey"),
    transports: parseTransportsColumn(r.transports),
    lastUsedAt: r.lastUsedAt ? new Date(r.lastUsedAt).toISOString() : null,
    createdAt: r.createdAt
      ? new Date(r.createdAt).toISOString()
      : new Date().toISOString(),
  };
}

export async function saveAccountPasskey(
  db: any,
  params: {
    accountId: number;
    credentialId: string;
    publicKeyPem: string;
    coseAlg: number;
    signCount: number;
    deviceName?: string | null;
    transports?: string[] | null;
  }
): Promise<{ id: number; credentialId: string }> {
  if (!db) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Baza de date nu este disponibilă.",
    });
  }
  await ensureWebAuthnAndTeamTables(db);

  const normalizedId = toBase64Url(fromBase64Url(params.credentialId));
  const existing = await getPasskeyByCredentialId(db, normalizedId);
  if (existing && existing.accountId !== params.accountId) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "Acest Passkey este deja asociat unui alt cont.",
    });
  }

  const cleanDeviceName =
    (params.deviceName || "").trim().slice(0, 160) || "Apple Passkey";
  const transportsStr =
    params.transports && params.transports.length > 0
      ? params.transports
          .map((t) => t.trim())
          .filter(Boolean)
          .join(",")
          .slice(0, 160)
      : null;

  if (existing && existing.accountId === params.accountId) {
    await db.execute(sql`
      UPDATE webauthnCredentials
      SET publicKeyPem = ${params.publicKeyPem},
          coseAlg = ${params.coseAlg},
          signCount = ${params.signCount},
          deviceName = ${cleanDeviceName},
          transports = ${transportsStr},
          lastUsedAt = CURRENT_TIMESTAMP
      WHERE id = ${existing.id} AND accountId = ${params.accountId}
    `);
    return { id: existing.id, credentialId: normalizedId };
  }

  const ins = await db.execute(sql`
    INSERT INTO webauthnCredentials
      (accountId, credentialId, publicKeyPem, coseAlg, signCount, deviceName, transports, lastUsedAt)
    VALUES
      (${params.accountId}, ${normalizedId}, ${params.publicKeyPem}, ${params.coseAlg}, ${params.signCount}, ${cleanDeviceName}, ${transportsStr}, CURRENT_TIMESTAMP)
  `);

  // Automatically ensure biometric app lock is enabled when a passkey is activated on the account
  try {
    await db.execute(sql`
      INSERT INTO webauthnAccountPrefs (accountId, appLockEnabled, appLockScope, reLockAfterSeconds)
      VALUES (${params.accountId}, 1, 'mobile_pwa', 15)
      ON DUPLICATE KEY UPDATE appLockEnabled = 1, updatedAt = CURRENT_TIMESTAMP
    `);
  } catch {}

  return { id: unwrapInsertId(ins), credentialId: normalizedId };
}

export async function touchPasskeyUsage(
  db: any,
  passkeyId: number,
  newSignCount: number
): Promise<void> {
  if (!db || !passkeyId) return;
  await ensureWebAuthnAndTeamTables(db);
  await db.execute(sql`
    UPDATE webauthnCredentials
    SET signCount = ${newSignCount},
        lastUsedAt = CURRENT_TIMESTAMP
    WHERE id = ${passkeyId}
  `);
}

export async function deleteAccountPasskey(
  db: any,
  accountId: number,
  passkeyId: number
): Promise<{ success: true }> {
  if (!db) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Baza de date nu este disponibilă.",
    });
  }
  await ensureWebAuthnAndTeamTables(db);
  await db.execute(sql`
    DELETE FROM webauthnCredentials
    WHERE id = ${passkeyId}
      AND accountId = ${accountId}
  `);
  return { success: true };
}

export type BiometricAppLockScope = "mobile_pwa" | "all";

export interface AccountBiometricLockState {
  passkeyCount: number;
  configuredAppLockEnabled: boolean;
  appLockEnabled: boolean;
  appLockScope: BiometricAppLockScope;
  reLockAfterSeconds: number;
}

export function normalizeBiometricAppLockScope(
  raw?: string | null
): BiometricAppLockScope {
  return String(raw || "").trim().toLowerCase() === "all"
    ? "all"
    : "mobile_pwa";
}

export function normalizeBiometricReLockSeconds(
  raw?: number | string | null
): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return 15;
  if (num > 3600) return 3600;
  return Math.round(num);
}

/**
 * Resolves the active account's Biometric App Lock configuration.
 * Defaults to `appLockEnabled: true` (`scope: 'mobile_pwa'`, `reLockAfterSeconds: 15`)
 * automatically as soon as the account has at least 1 registered Passkey, and
 * forces `appLockEnabled: false` when `passkeyCount === 0` so an account without
 * passkeys can never be locked.
 */
export async function getAccountBiometricLockState(
  db: any,
  accountId: number
): Promise<AccountBiometricLockState> {
  if (!db || !accountId) {
    return {
      passkeyCount: 0,
      configuredAppLockEnabled: false,
      appLockEnabled: false,
      appLockScope: "mobile_pwa",
      reLockAfterSeconds: 15,
    };
  }
  await ensureWebAuthnAndTeamTables(db);

  const countRows = unwrapRows<{ cnt: number | string }>(
    await db.execute(sql`
      SELECT COUNT(*) AS cnt
      FROM webauthnCredentials
      WHERE accountId = ${accountId}
    `)
  );
  const passkeyCount = Number(countRows[0]?.cnt ?? 0);

  const prefRows = unwrapRows<{
    appLockEnabled: number | boolean;
    appLockScope: string | null;
    reLockAfterSeconds: number | string | null;
  }>(
    await db.execute(sql`
      SELECT appLockEnabled, appLockScope, reLockAfterSeconds
      FROM webauthnAccountPrefs
      WHERE accountId = ${accountId}
      LIMIT 1
    `)
  );

  const hasPref = prefRows.length > 0;
  const configuredAppLockEnabled = hasPref
    ? Boolean(Number(prefRows[0].appLockEnabled))
    : true;
  const appLockScope = hasPref
    ? normalizeBiometricAppLockScope(prefRows[0].appLockScope)
    : "mobile_pwa";
  const reLockAfterSeconds = hasPref
    ? normalizeBiometricReLockSeconds(prefRows[0].reLockAfterSeconds)
    : 15;

  return {
    passkeyCount,
    configuredAppLockEnabled,
    appLockEnabled: passkeyCount > 0 && configuredAppLockEnabled,
    appLockScope,
    reLockAfterSeconds,
  };
}

export async function upsertAccountBiometricLockPrefs(
  db: any,
  accountId: number,
  patch: {
    appLockEnabled?: boolean;
    appLockScope?: BiometricAppLockScope;
    reLockAfterSeconds?: number;
  }
): Promise<AccountBiometricLockState> {
  if (!db || !accountId) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Baza de date nu este disponibilă.",
    });
  }
  await ensureWebAuthnAndTeamTables(db);

  const current = await getAccountBiometricLockState(db, accountId);
  const nextEnabled =
    patch.appLockEnabled !== undefined
      ? (patch.appLockEnabled ? 1 : 0)
      : (current.configuredAppLockEnabled ? 1 : 0);
  const nextScope =
    patch.appLockScope !== undefined
      ? normalizeBiometricAppLockScope(patch.appLockScope)
      : current.appLockScope;
  const nextReLock =
    patch.reLockAfterSeconds !== undefined
      ? normalizeBiometricReLockSeconds(patch.reLockAfterSeconds)
      : current.reLockAfterSeconds;

  await db.execute(sql`
    INSERT INTO webauthnAccountPrefs (accountId, appLockEnabled, appLockScope, reLockAfterSeconds)
    VALUES (${accountId}, ${nextEnabled}, ${nextScope}, ${nextReLock})
    ON DUPLICATE KEY UPDATE
      appLockEnabled = ${nextEnabled},
      appLockScope = ${nextScope},
      reLockAfterSeconds = ${nextReLock},
      updatedAt = CURRENT_TIMESTAMP
  `);

  return getAccountBiometricLockState(db, accountId);
}

// ============================================================================
// 4. TEAM MANAGEMENT CRUD (STRICTLY SCOPED TO tenantId)
// ============================================================================

export interface TenantTeamMemberItem {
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

export async function listTenantTeamMembers(
  db: any,
  tenantId: number
): Promise<TenantTeamMemberItem[]> {
  if (!db || !tenantId) return [];
  await ensureWebAuthnAndTeamTables(db);

  const rows = unwrapRows<any>(
    await db.execute(sql`
      SELECT
        ut.id AS membershipId,
        ut.userId AS userId,
        a.email AS email,
        ut.displayName AS displayName,
        ut.role AS dbRole,
        ut.teamRole AS teamRole,
        ut.isActive AS isActive,
        a.role AS accountRole,
        a.lastLoginAt AS lastLoginAt,
        ut.createdAt AS createdAt,
        (
          SELECT COUNT(*)
          FROM webauthnCredentials wc
          WHERE wc.accountId = ut.userId
        ) AS passkeyCount
      FROM userTenants ut
      INNER JOIN accounts a ON a.id = ut.userId
      WHERE ut.tenantId = ${tenantId}
      ORDER BY ut.isActive DESC, ut.id ASC
    `)
  );

  return rows.map((r) => ({
    membershipId: Number(r.membershipId),
    userId: Number(r.userId),
    email: String(r.email),
    displayName: r.displayName ? String(r.displayName) : null,
    dbRole: String(r.dbRole || "user"),
    accountRole: String(r.accountRole || "user"),
    teamRole: normalizeEffectiveTeamRole(r.dbRole, r.teamRole, r.accountRole),
    isActive: Number(r.isActive) === 1,
    lastLoginAt: r.lastLoginAt ? new Date(r.lastLoginAt).toISOString() : null,
    passkeyCount: Number(r.passkeyCount || 0),
    createdAt: r.createdAt ? new Date(r.createdAt).toISOString() : null,
  }));
}

export async function addOrInviteTenantTeamMember(
  db: any,
  tenantId: number,
  input: {
    email: string;
    displayName?: string | null;
    initialPassword?: string | null;
    teamRole: GranularTeamRole;
  }
): Promise<{
  membershipId: number;
  userId: number;
  email: string;
  accountCreated: boolean;
  teamRole: GranularTeamRole;
}> {
  if (!db || !tenantId) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Baza de date nu este disponibilă.",
    });
  }
  await ensureWebAuthnAndTeamTables(db);

  const cleanEmail = String(input.email || "")
    .trim()
    .toLowerCase();
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Adresa de email a colegului este invalidă.",
    });
  }

  const cleanDisplayName = input.displayName?.trim()
    ? input.displayName.trim().slice(0, 160)
    : null;
  const mappedDbRole = mapTeamRoleToDbRole(input.teamRole);

  const existingAccRows = unwrapRows<{
    id: number;
    email: string;
    passwordHash: string | null;
    tenantId: number | null;
    role: string;
  }>(
    await db.execute(sql`
      SELECT id, email, passwordHash, tenantId, role
      FROM accounts
      WHERE LOWER(email) = ${cleanEmail}
      LIMIT 1
    `)
  );

  let targetUserId = 0;
  let accountCreated = false;

  if (existingAccRows.length > 0) {
    const existingAcc = existingAccRows[0];
    targetUserId = Number(existingAcc.id);

    // Never overwrite an existing user's password unless they had none
    if (
      !existingAcc.passwordHash &&
      input.initialPassword &&
      input.initialPassword.trim().length >= 8
    ) {
      const pwHash = await hashPassword(input.initialPassword.trim());
      await db.execute(sql`
        UPDATE accounts
        SET passwordHash = ${pwHash}
        WHERE id = ${targetUserId}
      `);
    }

    if (!existingAcc.tenantId) {
      await db.execute(sql`
        UPDATE accounts
        SET tenantId = ${tenantId}
        WHERE id = ${targetUserId} AND tenantId IS NULL
      `);
    }
  } else {
    const rawPassword = String(input.initialPassword || "");
    if (rawPassword.trim().length < 8) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Acest email nu are încă un cont SmartInvoice. Setează o parolă inițială de minim 8 caractere (după prima conectare își poate activa Face ID / Touch ID).",
      });
    }

    await createAccount(cleanEmail, rawPassword, tenantId, "user");
    const createdAcc = await getAccountByEmail(cleanEmail);
    if (!createdAcc) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "Contul colegului nu a putut fi creat.",
      });
    }
    targetUserId = Number(createdAcc.id);
    accountCreated = true;
  }

  const existingMembershipRows = unwrapRows<{ id: number; displayName: string | null }>(
    await db.execute(sql`
      SELECT id, displayName
      FROM userTenants
      WHERE userId = ${targetUserId}
        AND tenantId = ${tenantId}
      LIMIT 1
    `)
  );

  if (existingMembershipRows.length > 0) {
    const membershipId = Number(existingMembershipRows[0].id);
    const nextDisplayName =
      cleanDisplayName ?? existingMembershipRows[0].displayName ?? null;
    await db.execute(sql`
      UPDATE userTenants
      SET role = ${mappedDbRole},
          teamRole = ${input.teamRole},
          displayName = ${nextDisplayName},
          isActive = 1
      WHERE id = ${membershipId}
        AND tenantId = ${tenantId}
    `);
    return {
      membershipId,
      userId: targetUserId,
      email: cleanEmail,
      accountCreated,
      teamRole: input.teamRole,
    };
  }

  const ins = await db.execute(sql`
    INSERT INTO userTenants (userId, tenantId, role, teamRole, displayName, isActive)
    VALUES (${targetUserId}, ${tenantId}, ${mappedDbRole}, ${input.teamRole}, ${cleanDisplayName}, 1)
  `);

  return {
    membershipId: unwrapInsertId(ins),
    userId: targetUserId,
    email: cleanEmail,
    accountCreated,
    teamRole: input.teamRole,
  };
}

export async function updateTenantTeamMemberRole(
  db: any,
  tenantId: number,
  actorUserId: number,
  input: {
    membershipId: number;
    teamRole: GranularTeamRole;
    displayName?: string | null;
  }
): Promise<{ success: true; teamRole: GranularTeamRole }> {
  if (!db || !tenantId) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Baza de date nu este disponibilă.",
    });
  }
  await ensureWebAuthnAndTeamTables(db);

  const rows = unwrapRows<{
    id: number;
    userId: number;
    role: string;
    teamRole: string | null;
    isActive: number;
    accountRole: string;
  }>(
    await db.execute(sql`
      SELECT
        ut.id,
        ut.userId,
        ut.role,
        ut.teamRole,
        ut.isActive,
        a.role AS accountRole
      FROM userTenants ut
      INNER JOIN accounts a ON a.id = ut.userId
      WHERE ut.id = ${input.membershipId}
        AND ut.tenantId = ${tenantId}
      LIMIT 1
    `)
  );

  if (rows.length === 0) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Membrul echipei nu a fost găsit pe această firmă.",
    });
  }

  const target = rows[0];
  if (target.accountRole === "superadmin" && input.teamRole !== "admin") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Contul Superadmin păstrează permanent drepturi complete de Administrator.",
    });
  }

  const currentEffective = normalizeEffectiveTeamRole(
    target.role,
    target.teamRole,
    target.accountRole
  );

  // Prevent demoting oneself if sole active admin of tenantId
  if (
    Number(target.userId) === Number(actorUserId) &&
    currentEffective === "admin" &&
    input.teamRole !== "admin"
  ) {
    const allActiveMembers = await listTenantTeamMembers(db, tenantId);
    const otherActiveAdmins = allActiveMembers.filter(
      (m) =>
        m.isActive &&
        m.userId !== Number(actorUserId) &&
        m.teamRole === "admin"
    );
    if (otherActiveAdmins.length === 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Nu îți poți reduce propriul rol deoarece ești singurul Administrator activ pe această firmă.",
      });
    }
  }

  const mappedDbRole = mapTeamRoleToDbRole(input.teamRole);

  if (input.displayName !== undefined) {
    const cleanDisplayName = input.displayName?.trim()
      ? input.displayName.trim().slice(0, 160)
      : null;
    await db.execute(sql`
      UPDATE userTenants
      SET role = ${mappedDbRole},
          teamRole = ${input.teamRole},
          displayName = ${cleanDisplayName}
      WHERE id = ${input.membershipId}
        AND tenantId = ${tenantId}
    `);
  } else {
    await db.execute(sql`
      UPDATE userTenants
      SET role = ${mappedDbRole},
          teamRole = ${input.teamRole}
      WHERE id = ${input.membershipId}
        AND tenantId = ${tenantId}
    `);
  }

  return { success: true, teamRole: input.teamRole };
}

export async function setTenantTeamMemberActive(
  db: any,
  tenantId: number,
  actorUserId: number,
  input: {
    membershipId: number;
    isActive: boolean;
  }
): Promise<{ success: true; isActive: boolean }> {
  if (!db || !tenantId) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Baza de date nu este disponibilă.",
    });
  }
  await ensureWebAuthnAndTeamTables(db);

  const rows = unwrapRows<{
    id: number;
    userId: number;
    accountRole: string;
  }>(
    await db.execute(sql`
      SELECT ut.id, ut.userId, a.role AS accountRole
      FROM userTenants ut
      INNER JOIN accounts a ON a.id = ut.userId
      WHERE ut.id = ${input.membershipId}
        AND ut.tenantId = ${tenantId}
      LIMIT 1
    `)
  );

  if (rows.length === 0) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Membrul echipei nu a fost găsit pe această firmă.",
    });
  }

  const target = rows[0];
  if (!input.isActive && Number(target.userId) === Number(actorUserId)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Nu îți poți dezactiva propriul acces pe firma curentă.",
    });
  }

  if (!input.isActive && target.accountRole === "superadmin") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Accesul contului Superadmin nu poate fi dezactivat.",
    });
  }

  await db.execute(sql`
    UPDATE userTenants
    SET isActive = ${input.isActive ? 1 : 0}
    WHERE id = ${input.membershipId}
      AND tenantId = ${tenantId}
  `);

  return { success: true, isActive: input.isActive };
}
