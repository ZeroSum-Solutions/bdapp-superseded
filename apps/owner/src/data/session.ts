import * as SecureStore from "expo-secure-store";
import { useSyncExternalStore } from "react";
import { DASHBOARD_URL } from "../config";
import { createAuthClient } from "../lib/auth-client";
import { createSession, type SecretStore } from "../lib/session";

/** OA-8: only while the phone is unlocked, and never in a backup that another phone could open. */
const KEY = "owner.refresh", OPTIONS = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY } as const;
const store: SecretStore = {
  read: () => SecureStore.getItemAsync(KEY, OPTIONS),
  write: (value) => SecureStore.setItemAsync(KEY, value, OPTIONS),
  clear: () => SecureStore.deleteItemAsync(KEY, OPTIONS),
};
export const auth = createAuthClient({ baseUrl: DASHBOARD_URL, fetch: (url, init) => fetch(url, init) });
export const session = createSession({ auth, store, now: () => Date.now() });
export const useSession = () => useSyncExternalStore(session.subscribe, session.state);
