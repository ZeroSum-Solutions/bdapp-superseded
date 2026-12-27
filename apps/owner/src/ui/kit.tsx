import { avatarHue, formatDay, formatTime, initials, messageOf } from "@zs/client";
import { useEffect, useRef, useState, type ComponentRef, type ReactNode } from "react";
import {
  AccessibilityInfo, ActivityIndicator, Pressable, RefreshControl, ScrollView, Switch, Text, TextInput, useColorScheme, View,
  type StyleProp, type TextInputProps, type TextProps, type TextStyle, type ViewStyle,
} from "react-native";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { COLORS, RADIUS, SHADOW, SPACE, SPRING, TOUCH, TYPE, type ColorName, type Scheme, type TypeName, type Weight } from "./theme";

export function useTheme() {
  const scheme: Scheme = useColorScheme() === "dark" ? "dark" : "light";
  return { scheme, c: COLORS[scheme], shadow: SHADOW[scheme] };
}
export const FAMILY: Readonly<Record<Weight, string>> = {
  400: "Manrope_400Regular", 600: "Manrope_600SemiBold", 700: "Manrope_700Bold", 800: "Manrope_800ExtraBold",
};

/** Titles and button labels grow less: past this a word no longer fits the screen. Text to read grows without a limit. */
const MOST: Partial<Record<TypeName, number>> = { "page-title": 1.5, "kpi-value": 1.5, "card-title": 1.8, ui: 2.2 };
export function Txt({ type = "body", tone = "fg", weight, style, ...props }: TextProps & { type?: TypeName; tone?: ColorName; weight?: Weight }) {
  const { c } = useTheme(), t = TYPE[type];
  return <Text maxFontSizeMultiplier={MOST[type]} {...props} style={[{ color: c[tone], fontFamily: FAMILY[weight ?? t.weight], fontSize: t.size, lineHeight: t.line, letterSpacing: t.tracking }, style]} />;
}
export const Title = ({ children }: { children: ReactNode }) => <Txt type="page-title" accessibilityRole="header">{children}</Txt>;

export function Tray({ title, action, children, testID }: { title?: string; action?: ReactNode; children: ReactNode; testID?: string }) {
  const { c } = useTheme();
  return (
    <View testID={testID} style={{ backgroundColor: c.tray, borderRadius: RADIUS.tray, padding: 6, gap: 6 }}>
      {title ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 40, paddingHorizontal: 14, paddingTop: 4 }}>
          <Txt type="card-title" accessibilityRole="header" style={{ flexShrink: 1 }}>{title}</Txt>{action}
        </View>
      ) : null}
      {children}
    </View>
  );
}
export function Card({ children, style, testID }: { children: ReactNode; style?: StyleProp<ViewStyle>; testID?: string }) {
  const { c, shadow } = useTheme();
  return <View testID={testID} style={[{ backgroundColor: c.surface, borderRadius: RADIUS.lg, padding: SPACE[4], boxShadow: shadow.card }, style]}>{children}</View>;
}
export function Divider() {
  const { c } = useTheme();
  return <View style={{ height: 1, backgroundColor: c["border-soft"] }} />;
}

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);
type Variant = "primary" | "secondary" | "ghost" | "danger";
/** While `busyLabel` shows, the button takes no second tap. */
export function Btn({ label, busyLabel, busy = false, disabled = false, variant = "primary", selected, hint, spoken, icon, onPress, style }: {
  label: string; busyLabel?: string; busy?: boolean; disabled?: boolean; variant?: Variant; selected?: boolean; hint?: string; spoken?: string; icon?: ReactNode;
  onPress: () => void; style?: StyleProp<ViewStyle>;
}) {
  const { c } = useTheme(), still = useReducedMotion(), scale = useSharedValue(1);
  const off = disabled || busy, moved = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  const press = (to: number) => { if (!still) scale.value = withSpring(to, SPRING.pop); };
  const [bg, fg] = ({ primary: ["primary", "primary-on"], secondary: ["surface", "fg"], ghost: [null, "fg-2"], danger: ["surface", "danger"] } as const)[variant];
  return (
    <AnimatedPressable accessibilityRole="button" accessibilityLabel={spoken ?? label} accessibilityHint={hint}
      accessibilityState={{ disabled: off, busy, ...(selected === undefined ? {} : { selected }) }} disabled={off} onPress={onPress} onPressIn={() => press(0.97)} onPressOut={() => press(1)}
      style={[{
        flexDirection: "row", gap: SPACE[2], minHeight: TOUCH, paddingHorizontal: SPACE[5], paddingVertical: SPACE[2], borderRadius: RADIUS.pill, alignItems: "center", justifyContent: "center",
        opacity: off && !busy ? 0.5 : 1, ...(bg ? { backgroundColor: c[bg] } : {}),
        ...(variant === "secondary" || variant === "danger" ? { boxShadow: `inset 0 0 0 1px ${c[variant === "danger" ? "danger" : "border-strong"]}` } : {}),
      }, moved, style]}>
      {icon}
      <Txt type="ui" weight={700} tone={fg} style={{ flexShrink: 1, textAlign: "center" }}>{busy ? busyLabel ?? label : label}</Txt>
    </AnimatedPressable>
  );
}

export type Tone = "neutral" | "info" | "success" | "warn" | "danger" | "accent";
export function Badge({ children, tone = "neutral" }: { children: string; tone?: Tone }) {
  const { c } = useTheme();
  const [bg, fg] = tone === "neutral" ? [c.inset, "fg-2" as const] : [c[`${tone}-tint`], tone === "accent" ? "accent-ink" as const : tone];
  return (
    <View style={{ minHeight: 26, paddingHorizontal: 10, paddingVertical: 4, borderRadius: RADIUS.pill, justifyContent: "center", backgroundColor: bg }}>
      <Txt type="meta" weight={700} tone={fg}>{children}</Txt>
    </View>
  );
}

const hex = (color: string, at: number) => Number.parseInt(color.slice(at, at + 2), 16);
const darker = (color: string) => `rgb(${[1, 3, 5].map((at) => Math.round(hex(color, at) * 0.42)).join(", ")})`;
export function Avatar({ name, size = 40 }: { name: string; size?: 40 | 56 }) {
  const { scheme } = useTheme(), hue = avatarHue(name);
  return (
    <View accessible={false} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden style={{
      width: size, height: size, borderRadius: RADIUS.pill, alignItems: "center", justifyContent: "center",
      borderWidth: 1, borderColor: `${hue}66`, experimental_backgroundImage: `linear-gradient(135deg, ${hue}26, ${hue}4d)`,
    }}>
      <Text allowFontScaling={false} style={{ fontFamily: FAMILY[600], fontSize: size * 0.38, color: scheme === "dark" ? hue : darker(hue) }}>{initials(name)}</Text>
    </View>
  );
}

export function Notice({ tone, children, action }: { tone: "info" | "warn" | "danger"; children: string; action?: ReactNode }) {
  const { c } = useTheme();
  useEffect(() => { if (tone === "danger") AccessibilityInfo.announceForAccessibility(children); }, [tone, children]);
  return (
    <View accessibilityRole={tone === "danger" ? "alert" : undefined} style={{ backgroundColor: c[`${tone}-tint`], borderRadius: RADIUS.md, padding: SPACE[3], gap: SPACE[2] }}>
      <Txt type="ui" tone={tone}>{children}</Txt>{action}
    </View>
  );
}
export const ErrorNote = ({ error, message, retry }: { error: unknown; message?: string | undefined; retry?: (() => void) | undefined }) => (
  <Notice tone="danger" action={retry ? <Btn variant="secondary" label="Try again" onPress={retry} style={{ alignSelf: "flex-start" }} /> : null}>
    {message ?? messageOf(error)}
  </Notice>
);
export function Loading({ label, rows = 3 }: { label: string; rows?: number }) {
  const { c } = useTheme();
  return (
    <View accessible accessibilityRole="progressbar" accessibilityLabel={label} style={{ gap: SPACE[3], paddingVertical: SPACE[1] }}>
      {Array.from({ length: rows }, (_, i) => <View key={i} style={{ height: 18, width: `${92 - i * 14}%`, borderRadius: RADIUS.sm, backgroundColor: c.skeleton }} />)}
    </View>
  );
}
export const Empty = ({ title, children }: { title: string; children: string }) => (
  <Card style={{ paddingVertical: SPACE[8], alignItems: "center", gap: SPACE[2] }}>
    <Txt type="card-title" style={{ textAlign: "center" }}>{title}</Txt><Txt tone="muted" style={{ textAlign: "center" }}>{children}</Txt>
  </Card>
);

/** `quiet`: a heading right above the field already shows its label, so only a screen reader gets it. */
export function Field({ label, quiet = false, help, error, style, ...props }: TextInputProps & { label: string; quiet?: boolean; help?: string; error?: string | null }) {
  const { c, scheme } = useTheme(), [focused, setFocused] = useState(false);
  useEffect(() => { if (error) AccessibilityInfo.announceForAccessibility(error); }, [error]);
  const edge = error ? c.danger : focused ? c.accent : c["border-strong"];
  const text: TextStyle = { fontFamily: FAMILY[400], fontSize: TYPE.field.size, color: c.fg };
  return (
    <View style={{ gap: 6 }}>
      {quiet ? null : <Txt type="ui" weight={700} accessible={false} accessibilityElementsHidden importantForAccessibility="no">{label}</Txt>}
      <TextInput accessibilityLabel={label} accessibilityHint={error ?? help} placeholderTextColor={c.meta} keyboardAppearance={scheme} selectionColor={c.accent}
        {...props} onFocus={(e) => { setFocused(true); props.onFocus?.(e); }} onBlur={(e) => { setFocused(false); props.onBlur?.(e); }}
        style={[text, { minHeight: 48, paddingHorizontal: SPACE[4], paddingVertical: SPACE[3], borderRadius: RADIUS.md, backgroundColor: c.surface,
          boxShadow: `inset 0 0 0 ${focused || error ? 2 : 1}px ${edge}` }, style]} />
      {error ? <Txt type="ui" tone="danger" accessibilityRole="alert">{error}</Txt> : help ? <Txt type="meta" tone="meta">{help}</Txt> : null}
    </View>
  );
}

/** The phone's own switch, with its label as one thing to a screen reader. */
export function Toggle({ label, value, onChange, off = false }: { label: string; value: boolean; onChange: (on: boolean) => void; off?: boolean }) {
  const { c } = useTheme();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE[3], minHeight: TOUCH }}>
      <Txt type="ui" weight={700} style={{ flex: 1 }} accessible={false} accessibilityElementsHidden importantForAccessibility="no">{label}</Txt>
      <Switch accessibilityLabel={label} value={value} onValueChange={onChange} disabled={off} trackColor={{ true: c.accent }} />
    </View>
  );
}

/** The dock floats over the end of a tab's page, so the page leaves room for it. */
export const DOCK_ROOM = 104;
/** `top`: something new to see at the top, so each new one scrolls there. */
export function Screen({ children, dock = true, refresh, testID, top = null }: { children: ReactNode; dock?: boolean; refresh?: () => Promise<unknown>; testID?: string; top?: object | null }) {
  const { c } = useTheme(), edge = useSafeAreaInsets(), [pulling, setPulling] = useState(false);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  useEffect(() => { if (top) scroll.current?.scrollTo({ y: 0, animated: false }); }, [top]);
  const pull = refresh && (() => { setPulling(true); void refresh().finally(() => setPulling(false)); });
  return (
    <ScrollView ref={scroll} testID={testID} style={{ flex: 1, backgroundColor: c.bg }} keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive" automaticallyAdjustKeyboardInsets={dock}
      contentContainerStyle={{ paddingTop: (dock ? edge.top : 0) + SPACE[4], paddingHorizontal: SPACE[4], paddingBottom: edge.bottom + (dock ? DOCK_ROOM : SPACE[6]), gap: SPACE[6] }}
      {...(pull ? { refreshControl: <RefreshControl refreshing={pulling} onRefresh={pull} tintColor={c.muted} /> } : {})}>
      {children}
    </ScrollView>
  );
}
export function Waiting({ label }: { label: string }) {
  const { c } = useTheme();
  return <View style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: c.bg }}><ActivityIndicator accessibilityLabel={label} color={c.muted} /></View>;
}
export const when = (iso: string, zone: string) => `${formatDay(iso, zone)}, ${formatTime(iso, zone)}`;
