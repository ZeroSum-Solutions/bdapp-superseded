import * as SecureStore from "expo-secure-store";
import * as Speech from "expo-speech";
import { requireOptionalNativeModule } from "expo";
import { AccessibilityInfo, Platform } from "react-native";
import { createEar, type SpeechModule } from "../lib/ear";
import { createVoice, type Mouth, type Voice } from "../lib/voice";

const KEY = "owner.read-aloud", OPTIONS = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY } as const;
const after = (ms: number, work: () => void) => { const timer = setTimeout(work, ms); return () => clearTimeout(timer); };
/** expo-speech on Android takes no region, and then speaks in the language of the phone. */
const LANGUAGE = Platform.OS === "android" ? "en" : "en-US";
const mouth: Mouth = {
  // Its own audio session: the app's own one is the recogniser's.
  say: (text, done) => Speech.speak(text, { language: LANGUAGE, useApplicationAudioSession: false, onDone: done, onStopped: done, onError: done }),
  stop: () => void Speech.stop(),
  async ready() {
    // Until Android's voice is ready, expo-speech keeps what it should say, and its stop does not clear that. The list of voices comes after.
    if (Platform.OS === "android") await Speech.getAvailableVoicesAsync();
    return !await AccessibilityInfo.isScreenReaderEnabled();
  },
};
/** Null in a build without the speech module, such as Expo Go: then there is no Talk. */
const speech = requireOptionalNativeModule<SpeechModule>("ExpoSpeechRecognition");
export const makeVoice = (onHeard: (words: string) => void): Voice | null => speech && createVoice({
  ear: createEar(speech, { os: Platform.OS, version: Number(Platform.Version) }, after), mouth, after, onHeard,
  aloud: {
    read: async () => await SecureStore.getItemAsync(KEY, OPTIONS) !== "off",
    write: (on) => SecureStore.setItemAsync(KEY, on ? "on" : "off", OPTIONS),
  },
});
