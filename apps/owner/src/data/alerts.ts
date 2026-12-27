import * as Notifications from "expo-notifications";
import Constants from "expo-constants";
import { randomUUID } from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { createAlerts, createTaps, type PushPort } from "../lib/alerts";
import type { SecretStore } from "../lib/session";

const CHANNEL = "approvals", KEY = "owner.alert-device", OPTIONS = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY } as const;
const record: SecretStore = {
  read: () => SecureStore.getItemAsync(KEY, OPTIONS),
  write: (value) => SecureStore.setItemAsync(KEY, value, OPTIONS),
  clear: () => SecureStore.deleteItemAsync(KEY, OPTIONS),
};
/** Apple's answer can fail to come at all. Without a limit the button would wait for ever, and so would a sign-out. */
const TOKEN_MS = 20_000;
const within = <T,>(work: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error("The phone gave no push token in time")), TOKEN_MS); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
};
/** Expo's module keeps a token that it gave fresh by itself, also after a restart. That has to end first, or the phone would sign up again. */
const unregister = async () => {
  await Notifications.setAutoServerRegistrationEnabledAsync(false);
  await Notifications.unregisterForNotificationsAsync();
};
let asked = 0;
const push: PushPort = {
  async permission() {
    const p = await Notifications.getPermissionsAsync();
    if (!p.granted) return p.canAskAgain ? "unasked" : "blocked";
    // On Android the owner can switch off this one kind of alert and leave the app's permission on.
    const channel = Platform.OS === "android" ? await Notifications.getNotificationChannelAsync(CHANNEL) : null;
    return channel?.importance === Notifications.AndroidImportance.NONE ? "blocked" : "granted";
  },
  async ask() {
    // Android shows its question only once a channel exists, and an alert without one makes no sound.
    if (Platform.OS === "android") {
      await Notifications.setNotificationChannelAsync(CHANNEL, { name: "Approvals", importance: Notifications.AndroidImportance.HIGH });
    }
    return (await Notifications.requestPermissionsAsync()).granted;
  },
  async token() {
    const projectId: unknown = Constants.expoConfig?.extra?.eas?.projectId;
    if (typeof projectId !== "string") throw new Error("This build names no Expo project");
    const mine = asked += 1, work = Notifications.getExpoPushTokenAsync({ projectId });
    try { return (await within(work)).data; } catch (error) {
      // It may still succeed later, and sign the phone up after this gave up. A newer try owns the phone then.
      void work.then(() => mine === asked ? unregister() : undefined).catch(() => undefined);
      throw error;
    }
  },
  unregister,
};
export const alerts = createAlerts({ push, record, newId: randomUUID });
export const taps = createTaps();

const take = ({ actionIdentifier, notification: { request } }: Notifications.NotificationResponse) => {
  Notifications.clearLastNotificationResponse(); // Taken now, so no later look finds it again.
  if (actionIdentifier === Notifications.DEFAULT_ACTION_IDENTIFIER) taps.take(request.identifier, request.content.data);
};
/** From the start of the app, signed in or not. An app that a tap started learns of it only by asking. */
export function listenForTaps(): () => void {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: false, shouldSetBadge: false }),
  });
  const sub = Notifications.addNotificationResponseReceivedListener(take), first = Notifications.getLastNotificationResponse();
  if (first) take(first);
  return () => sub.remove();
}
