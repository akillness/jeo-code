import { refreshStoredOAuth, setOauthToken, type AuthProvider, type RefreshResult } from "./storage";
import { classifyRefreshFailure, OAUTH_REFRESH_SKEW_MS } from "./token-refresh";

export { classifyRefreshFailure, OAUTH_REFRESH_SKEW_MS };
export type { RefreshResult };

/**
 * Exchange the stored refresh token for a fresh access token via the provider's
 * real OAuth token endpoint, persist it, and return the updated credential.
 */
export async function refreshOAuthToken(provider: AuthProvider, opts?: { force?: boolean }): Promise<RefreshResult> {
  return refreshStoredOAuth(provider, opts);
}

/** Persist a new OAuth bearer token, replacing the provider's stored login. */
export async function rotateOAuthToken(provider: AuthProvider, newToken: string): Promise<void> {
  await setOauthToken(provider, newToken);
}
