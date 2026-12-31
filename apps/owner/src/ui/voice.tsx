import { MicrophoneIcon } from "phosphor-react-native";
import { useEffect, useRef } from "react";
import { AccessibilityInfo, Linking, ScrollView, useWindowDimensions, View, type ScrollViewInstance } from "react-native";
import Animated, { cancelAnimation, Easing, useAnimatedStyle, useReducedMotion, useSharedValue, withRepeat, withTiming } from "react-native-reanimated";
import { useApp, useCompanion, useCompanionHere, useVoice } from "../data/app";
import { namesIn } from "../lib/companion";
import type { VoiceNotice } from "../lib/voice";
import { Btn, Card, Notice, Tray, Txt, useTheme } from "./kit";
import { RADIUS, SPACE, TOUCH } from "./theme";
import { useToast } from "./toast";

const TYPE_INSTEAD = "You can type instead.";
const SAYS: Record<VoiceNotice, string> = {
  refused: `The app cannot listen without the microphone. ${TYPE_INSTEAD}`,
  blocked: `This phone's settings block the microphone for this app. ${TYPE_INSTEAD}`,
  unavailable: `This phone cannot turn English speech into text by itself. ${TYPE_INSTEAD}`,
  off: `Speech is not ready on this iPhone. Dictation may be off in Settings, under General, Keyboard. ${TYPE_INSTEAD}`,
  nothing: "I heard no words. Tap Talk to try again.",
  failed: "Listening did not work. Try again, or type instead.",
};

export function TalkBtn() {
  const { voice, companion } = useApp(), { c } = useTheme();
  return <Btn label="Talk" icon={<MicrophoneIcon size={18} weight="bold" color={c["primary-on"]} />} hint="Listens until you pause"
    onPress={() => void voice?.talk(namesIn(companion.state().answer))} style={{ minHeight: 48 }} />;
}

/** A ring that breathes while the microphone is open. Without motion the filled mark says it alone. */
function Mark({ live }: { live: boolean }) {
  const { c } = useTheme(), still = useReducedMotion(), wave = useSharedValue(0);
  useEffect(() => {
    if (live && !still) wave.value = withRepeat(withTiming(1, { duration: 1_400, easing: Easing.out(Easing.quad) }), -1);
    return () => { cancelAnimation(wave); wave.value = 0; };
  }, [live, still, wave]);
  const ring = useAnimatedStyle(() => ({ opacity: wave.value === 0 ? 0 : 0.45 * (1 - wave.value), transform: [{ scale: 1 + wave.value * 0.5 }] }));
  const round = { width: 48, height: 48, borderRadius: RADIUS.pill } as const;
  return (
    <View accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Animated.View style={[round, { position: "absolute", backgroundColor: c.primary }, ring]} />
      <View style={[round, { alignItems: "center", justifyContent: "center", backgroundColor: live ? c.primary : c.inset }]}>
        <MicrophoneIcon size={24} weight="fill" color={live ? c["primary-on"] : c.muted} />
      </View>
    </View>
  );
}

/** CP-18: takes the place of the box while the phone listens. */
export function Listening() {
  const { voice } = useApp(), { phase, words } = useVoice(), live = phase === "listening", large = useWindowDimensions().fontScale > 1.5, scroll = useRef<ScrollViewInstance>(null);
  return (
    <View testID="listening" style={{ gap: SPACE[4] }}>
      <View style={{ flexDirection: large ? "column" : "row", alignItems: large ? "stretch" : "flex-start", gap: SPACE[3] }}>
        <Mark live={live} />
        <View style={{ ...(large ? {} : { flex: 1 }), minHeight: 48, justifyContent: "center", gap: 2 }}>
          <Txt type="ui" tone="muted">{live ? "Listening" : phase === "asking" ? "Waiting for the microphone" : "Finishing"}</Txt>
          {/* The newest words stay in view, and so do the buttons below. */}
          {words ? <ScrollView ref={scroll} nestedScrollEnabled style={{ maxHeight: large ? 280 : 160, flexGrow: 0 }} onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: false })}>
            <Txt weight={600}>{words}</Txt>
          </ScrollView> : live ? <Txt>Say what you need.</Txt> : null}
        </View>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACE[2] }}>
        <Btn label="Done" disabled={!live} onPress={() => voice?.done()} style={{ flexGrow: 1 }} />
        <Btn variant="secondary" label="Cancel" onPress={() => voice?.cancel()} style={{ flexGrow: 1 }} />
      </View>
    </View>
  );
}

export function VoiceNote() {
  const { notice } = useVoice();
  useEffect(() => { if (notice) AccessibilityInfo.announceForAccessibility(SAYS[notice]); }, [notice]);
  if (!notice) return null;
  return <Notice tone={notice === "nothing" ? "info" : "warn"} action={notice === "blocked"
    ? <Btn variant="secondary" label="Open settings" onPress={() => void Linking.openSettings()} style={{ alignSelf: "flex-start" }} /> : null}>{SAYS[notice]}</Notice>;
}

/** CP-19: what was heard, with a way to put it right. */
export function YouSaid({ words }: { words: string }) {
  const { companion } = useApp(), { busy } = useCompanion();
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: SPACE[3] }}>
      <Txt tone="muted" style={{ flexShrink: 1 }}>{`You said: ${words}`}</Txt>
      <Btn variant="ghost" label="Edit" hint="Puts these words in the box" disabled={busy} onPress={() => companion.edit(words)} style={{ paddingHorizontal: 0, minWidth: TOUCH, justifyContent: "flex-start" }} />
    </View>
  );
}

export function StopReading() {
  const { voice } = useApp(), { speaking } = useVoice();
  return speaking ? <Btn variant="secondary" label="Stop reading" onPress={() => voice?.hush()} /> : null;
}

/** Account: CP-20, for this phone. */
export function VoiceCard() {
  const { voice } = useApp(), { aloud } = useVoice(), { on } = useCompanionHere(), toast = useToast();
  if (!voice || !on) return null;
  const turn = async (to: boolean) => { if (!await voice.setAloud(to)) toast("This phone could not save that. It holds until the app closes."); };
  return (
    <Tray title="Voice">
      <Card style={{ gap: SPACE[3] }} testID="voice">
        <Txt weight={700}>{aloud ? "Answers to what you say are read aloud." : "Answers are not read aloud."}</Txt>
        <Txt type="ui" tone="muted">Your phone turns your speech into text by itself. The app makes no recording.</Txt>
        <Btn variant="secondary" label={aloud ? "Turn off reading aloud" : "Read answers aloud"} onPress={() => void turn(!aloud)} style={{ alignSelf: "flex-start" }} />
      </Card>
    </Tray>
  );
}
