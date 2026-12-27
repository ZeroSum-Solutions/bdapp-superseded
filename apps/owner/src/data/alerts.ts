import * as Notifications from "expo-notifications";
import Constants from "expo-constants";
import { randomUUID } from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { createAlerts, createTaps, type PushPort } from "../lib/alerts";
import type { SecretStore } from "../lib/session";

const KEY = "owner.alert-device", OPTIONS = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY } as const;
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
const push: PushPort = {
  async permission() {
    const p = await Notifications.getPermissionsAsync();
    return p.granted ? "granted" : p.canAskAgain ? "unasked" : "blocked";
  },
  async ask() {
    // Android shows its question only once a channel exists, and an alert without one makes no sound.
    if (Platform.OS === "android") {
      await Notifications.setNotificationChannelAsync("approvals", { name: "Approvals", importance: Notifications.AndroidImportance.HIGH });
    }
    return (await Notifications.requestPermissionsAsync()).granted;
  },
  async token() {
    const projectId: unknown = Constants.expoConfig?.extra?.eas?.projectId;
    if (typeof projectId !== "string") throw new Error("This build names no Expo project");
    return (await within(Notifications.getExpoPushTokenAsync({ projectId }))).data;
  },
  unregister: () => Notifications.unregisterForNotificationsAsync(),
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
