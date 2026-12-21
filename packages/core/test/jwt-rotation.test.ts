import { describe, expect, test } from "bun:test";
import { rotateAstrakeTokens, signAstrakeJwt, verifyJwtToken } from "../src/auth";

const ACCESS_SECRET = "test-access-secret-key-32-chars-minimum";
const REFRESH_SECRET = "test-refresh-secret-key-32-chars-minimum";

describe("rotateAstrakeTokens JTI return values (v1.0.3)", () => {
  test("returns previousRefreshJti, nextRefreshJti, accessJti, and preserves claims.jti", async () => {
    const initialJti = crypto.randomUUID();
    const initialRefresh = await signAstrakeJwt(
      {
        id: "user-123",
        role: "SUPER_ADMIN",
        jti: initialJti,
        token_use: "refresh",
        type: "refresh",
      },
      REFRESH_SECRET,
      { expiresInSeconds: 3600 },
    );

    const rotated = await rotateAstrakeTokens(initialRefresh, {
      secret: ACCESS_SECRET,
      refreshSecret: REFRESH_SECRET,
    });

    expect(rotated.previousRefreshJti).toBe(initialJti);
    expect(rotated.claims.jti).toBe(initialJti);
    expect(rotated.claims.id).toBe("user-123");
    expect(rotated.claims.role).toBe("SUPER_ADMIN");

    const accessClaims = await verifyJwtToken(rotated.accessToken, ACCESS_SECRET);
    const nextRefreshClaims = await verifyJwtToken(rotated.refreshToken, REFRESH_SECRET);

    expect(rotated.accessJti).toBeTruthy();
    expect(rotated.nextRefreshJti).toBeTruthy();
    expect(accessClaims.jti).toBe(rotated.accessJti);
    expect(nextRefreshClaims.jti).toBe(rotated.nextRefreshJti);
    expect(accessClaims.token_use).toBe("access");
    expect(nextRefreshClaims.token_use).toBe("refresh");

    // All three JTIs must be distinct UUIDs
    const unique = new Set([rotated.previousRefreshJti, rotated.nextRefreshJti, rotated.accessJti]);
    expect(unique.size).toBe(3);
  });

  test("handles incoming refresh tokens without a jti claim cleanly", async () => {
    const legacyRefresh = await signAstrakeJwt(
      { id: "user-456", token_use: "refresh", type: "refresh" },
      REFRESH_SECRET,
      { expiresInSeconds: 3600 },
    );

    const rotated = await rotateAstrakeTokens(legacyRefresh, {
      secret: ACCESS_SECRET,
      refreshSecret: REFRESH_SECRET,
    });

    expect(rotated.previousRefreshJti).toBeUndefined();
    expect(rotated.claims.jti).toBeUndefined();
    expect(rotated.nextRefreshJti).toBeTruthy();
    expect(rotated.accessJti).toBeTruthy();
    expect(rotated.nextRefreshJti).not.toBe(rotated.accessJti);
  });
});
