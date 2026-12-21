import { timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import type { AstrakeAuthConfig, AstrakeAuthResult } from "./types";

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function base64UrlDecode(input: string): string {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return Buffer.from(`${normalized}${pad}`, "base64").toString("utf8");
}

function base64UrlEncode(input: string): string {
  return Buffer.from(input, "utf8").toString("base64url");
}

export interface SignJwtOptions {
  expiresInSeconds?: number;
  issuer?: string;
  audience?: string;
}

/**
 * Signs an HS256 JWT token using native Web Crypto HMAC SHA-256.
 */
export async function signAstrakeJwt(
  payload: Record<string, unknown>,
  secret: string,
  options?: SignJwtOptions
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const claims: Record<string, unknown> = {
    iat: now,
    ...payload,
  };
  if (options?.expiresInSeconds !== undefined && claims.exp === undefined) {
    claims.exp = now + options.expiresInSeconds;
  }
  if (options?.issuer !== undefined && claims.iss === undefined) {
    claims.iss = options.issuer;
  }
  if (options?.audience !== undefined && claims.aud === undefined) {
    claims.aud = options.audience;
  }

  const headerPart = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payloadPart = base64UrlEncode(JSON.stringify(claims));
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signed = await crypto.subtle.sign("HMAC", key, encoder.encode(`${headerPart}.${payloadPart}`));
  const signaturePart = Buffer.from(signed).toString("base64url");
  return `${headerPart}.${payloadPart}.${signaturePart}`;
}

export interface RotateTokensOptions {
  secret: string;
  refreshSecret?: string;
  accessExpiresInSeconds?: number;
  refreshExpiresInSeconds?: number;
  issuer?: string;
  audience?: string;
  clockSkewSeconds?: number;
}

export interface RotatedAstrakeTokens {
  accessToken: string;
  refreshToken: string;
  claims: Record<string, unknown>;
  previousRefreshJti?: string;
  nextRefreshJti: string;
  accessJti: string;
}

/**
 * Verifies a refresh token and rotates it into a new access + refresh token pair.
 */
export async function rotateAstrakeTokens(
  refreshToken: string,
  options: RotateTokensOptions
): Promise<RotatedAstrakeTokens> {
  const verifySecret = options.refreshSecret ?? options.secret;
  const claims = await verifyJwtToken(refreshToken, verifySecret, {
    clockSkewSeconds: options.clockSkewSeconds ?? 0,
    issuer: options.issuer,
    audience: options.audience
  });

  if (claims.token_use === "access" || claims.type === "access") {
    throw new Error("Access token cannot be used as a refresh token.");
  }
  if (claims.token_use !== undefined && claims.token_use !== "refresh") {
    throw new Error("Token is not a refresh token.");
  }
  if (claims.type !== undefined && claims.type !== "refresh") {
    throw new Error("Token is not a refresh token.");
  }

  const previousRefreshJti =
    typeof claims.jti === "string" ? claims.jti : undefined;

  const baseClaims: Record<string, unknown> = { ...claims };
  delete baseClaims.iat;
  delete baseClaims.exp;
  delete baseClaims.jti;
  delete baseClaims.token_use;
  delete baseClaims.type;

  const accessJti = crypto.randomUUID();
  const nextRefreshJti = crypto.randomUUID();

  const accessToken = await signAstrakeJwt(
    { ...baseClaims, jti: accessJti, token_use: "access", type: "access" },
    options.secret,
    {
      expiresInSeconds: options.accessExpiresInSeconds ?? 900,
      issuer: options.issuer,
      audience: options.audience,
    }
  );

  const nextRefreshToken = await signAstrakeJwt(
    { ...baseClaims, jti: nextRefreshJti, token_use: "refresh", type: "refresh" },
    verifySecret,
    {
      expiresInSeconds: options.refreshExpiresInSeconds ?? 604_800,
      issuer: options.issuer,
      audience: options.audience,
    }
  );

  return {
    accessToken,
    refreshToken: nextRefreshToken,
    claims: {
      ...baseClaims,
      ...(previousRefreshJti ? { jti: previousRefreshJti } : {}),
    },
    previousRefreshJti,
    nextRefreshJti,
    accessJti,
  };
}

export interface VerifyJwtOptions {
  clockSkewSeconds?: number;
  issuer?: string;
  audience?: string;
  allowNoExpiry?: boolean;
}

export async function verifyJwtToken(
  token: string,
  secret: string,
  optionsOrSkew: number | VerifyJwtOptions = 0
): Promise<Record<string, unknown>> {
  const clockSkewSeconds = typeof optionsOrSkew === "number" ? optionsOrSkew : (optionsOrSkew.clockSkewSeconds ?? 0);
  const allowNoExpiry = typeof optionsOrSkew === "object" ? Boolean(optionsOrSkew.allowNoExpiry) : false;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new Error("Malformed JWT token.");
  }
  const [headerPart, payloadPart, signaturePart] = parts;

  let header: Record<string, unknown>;
  try {
    header = JSON.parse(base64UrlDecode(headerPart)) as Record<string, unknown>;
  } catch {
    throw new Error("Malformed JWT header.");
  }
  if (!header || typeof header !== "object" || header.alg !== "HS256") {
    throw new Error("Unsupported JWT algorithm.");
  }

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signed = await crypto.subtle.sign("HMAC", key, encoder.encode(`${headerPart}.${payloadPart}`));
  const expectedSignature = Buffer.from(signed).toString("base64url");

  if (!safeEqual(expectedSignature, signaturePart)) {
    throw new Error("Invalid JWT signature.");
  }

  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(base64UrlDecode(payloadPart)) as Record<string, unknown>;
  } catch {
    throw new Error("Malformed JWT payload.");
  }
  if (!claims || typeof claims !== "object" || Array.isArray(claims)) {
    throw new Error("Malformed JWT payload.");
  }

  const now = Math.floor(Date.now() / 1000);
  if (claims.exp === undefined) {
    if (!allowNoExpiry) {
      throw new Error("JWT token is missing required exp claim.");
    }
  } else {
    if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) {
      throw new Error("Invalid JWT exp claim.");
    }
    if (claims.exp < now - clockSkewSeconds) {
      throw new Error("JWT token has expired.");
    }
  }

  if (claims.nbf !== undefined) {
    if (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf)) {
      throw new Error("Invalid JWT nbf claim.");
    }
    if (claims.nbf > now + clockSkewSeconds) {
      throw new Error("JWT token is not yet valid.");
    }
  }

  if (typeof optionsOrSkew === "object") {
    if (optionsOrSkew.issuer && claims.iss !== optionsOrSkew.issuer) {
      throw new Error("Unexpected JWT issuer.");
    }
    if (optionsOrSkew.audience && claims.aud !== optionsOrSkew.audience) {
      throw new Error("Unexpected JWT audience.");
    }
  }

  return claims;
}

export async function verifyAstrakeJwt(
  token: string,
  secret: string,
  optionsOrSkew: number | VerifyJwtOptions = 0
): Promise<{ claims: Record<string, unknown> } | null> {
  try {
    const claims = await verifyJwtToken(token, secret, optionsOrSkew);
    return { claims };
  } catch {
    return null;
  }
}

async function verifyJwt(token: string, config: Extract<AstrakeAuthConfig, { mode: "jwt" }>): Promise<AstrakeAuthResult> {
  const claims = await verifyJwtToken(token, config.secret, {
    clockSkewSeconds: config.clockSkewSeconds,
    issuer: config.issuer,
    audience: config.audience,
    allowNoExpiry: config.allowNoExpiry
  });

  const mapping = config.claimMapping;
  const subjectKey = mapping?.subject ?? "sub";
  const rolesKey = mapping?.roles ?? "roles";
  const tenantKey = mapping?.tenantId ?? "tenant_id";

  const rawSubject = claims[subjectKey] ?? claims.sub ?? "anonymous";
  const rawRoles = claims[rolesKey] ?? claims.roles;
  let roles: string[] | undefined;
  if (Array.isArray(rawRoles)) {
    roles = rawRoles.map(String);
  } else if (typeof rawRoles === "string" && rawRoles.length > 0) {
    roles = [rawRoles];
  }

  const extractedScope: Record<string, unknown> =
    claims.scope && typeof claims.scope === "object" && !Array.isArray(claims.scope)
      ? { ...(claims.scope as Record<string, unknown>) }
      : {};

  const tenantVal = claims[tenantKey] ?? claims.tenant_id ?? extractedScope[tenantKey] ?? extractedScope.tenant_id;
  if (tenantVal !== undefined) {
    extractedScope.tenant_id = tenantVal;
    extractedScope[tenantKey] = tenantVal;
  }

  if (mapping?.scopes) {
    for (const scopeKey of mapping.scopes) {
      if (claims[scopeKey] !== undefined) {
        extractedScope[scopeKey] = claims[scopeKey];
      }
    }
  }

  return {
    subject: String(rawSubject),
    strategy: "jwt",
    token,
    claims,
    roles,
    scope: Object.keys(extractedScope).length > 0 ? extractedScope : undefined
  };
}

/**
 * Resolves authentication from a request context based on the provided configuration.
 *
 * Security Note: When using JWT mode, this function explicitly enforces the `exp` (expiration)
 * claim on every code path. If the token is expired, this function throws an error.
 */
export async function resolveAuthFromContext(
  c: Context,
  auth: AstrakeAuthConfig,
  tokenOverride?: string
): Promise<AstrakeAuthResult | undefined> {
  if (auth.mode === "disabled") {
    return undefined;
  }

  if (auth.mode === "custom") {
    const result = await auth.verify(c);
    if (!result) {
      throw new Error("Unauthorized.");
    }
    return {
      ...result,
      strategy: result.strategy ?? "custom"
    };
  }

  const headerName = auth.mode === "static" ? auth.header ?? "authorization" : "authorization";
  const headerValue = tokenOverride ?? c.req.header(headerName);
  if (!headerValue) {
    throw new Error("Missing authorization header.");
  }

  const bearerMatch = headerValue.match(/^Bearer\s+(.+)$/i);
  const token = bearerMatch ? bearerMatch[1]!.trim() : headerValue.trim();

  if (auth.mode === "static") {
    if (!safeEqual(token, auth.token)) {
      throw new Error("Invalid static token.");
    }

    return {
      subject: "static-token",
      strategy: "static",
      token
    };
  }

  return verifyJwt(token, auth);
}
