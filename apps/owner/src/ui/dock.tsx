import type { Icon } from "phosphor-react-native";
import { useEffect, useState, type ComponentProps, type Ref } from "react";
import { Pressable, useWindowDimensions, View, type ViewProps } from "react-native";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Txt, useTheme } from "./kit";
import { RADIUS, SPRING } from "./theme";

const PAD = 6, EDGE = 16, TABS = 6;
/** One size for every label: the largest at which the longest, "Customers", stays whole in its tab. */
export const dockLabelSize = (screen: number) => Math.min(12, Math.floor(((screen - 2 * (EDGE + PAD)) / TABS) * 0.191 * 2) / 2);
/** The page colour from the middle of the dock down, so nothing scrolls into sight beneath it. */
export function DockBacking() {
  const { c } = useTheme(), edge = useSafeAreaInsets();
  return <View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: Math.max(16, edge.bottom) + 33, backgroundColor: c.bg }} />;
}
/** DESIGN.md: a floating ink dock with labelled tabs, 16 above the bottom edge, and one lit pill that slides to the current tab. */
export function Dock({ index, count, children, style: _style, ...props }: ViewProps & { index: number; count: number }) {
  const { c, shadow } = useTheme(), edge = useSafeAreaInsets(), still = useReducedMotion();
  const [width, setWidth] = useState(0), x = useSharedValue(0), item = (width - PAD * 2) / count;
  useEffect(() => { if (width > 0) x.value = still ? index * item : withSpring(index * item, SPRING.slide); }, [index, item, still, width, x]);
  const lit = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }] }));
  return (
    <View {...props} accessibilityRole="tablist" onLayout={(e) => setWidth(e.nativeEvent.layout.width)} style={{
      position: "absolute", left: EDGE, right: EDGE, bottom: Math.max(16, edge.bottom), flexDirection: "row", padding: PAD,
      borderRadius: RADIUS.tray, backgroundColor: c.nav, boxShadow: shadow.raised,
    }}>
      {width > 0 ? <Animated.View pointerEvents="none" style={[{ position: "absolute", left: PAD, top: PAD, bottom: PAD, width: item, borderRadius: RADIUS.tray - PAD, backgroundColor: c["nav-lit"] }, lit]} /> : null}
      {children}
    </View>
  );
}

export function DockItem({ icon: Glyph, label, count = 0, isFocused = false, ref, ...props }: Omit<ComponentProps<typeof Pressable>, "children" | "style"> & {
  icon: Icon; label: string; count?: number; isFocused?: boolean; ref?: Ref<View>;
}) {
  const { c } = useTheme(), size = dockLabelSize(useWindowDimensions().width), tone = isFocused ? "accent-on" : "nav-fg";
  return (
    <Pressable {...props} ref={ref} accessibilityRole="tab" accessibilityState={{ selected: isFocused }}
      accessibilityLabel={count > 0 ? `${label}, ${count} waiting` : label}
      // As in the system's own tab bar: the label keeps its size, and with large text a long press shows it large.
      accessibilityShowsLargeContentViewer accessibilityLargeContentTitle={label}
      style={{ flex: 1, minHeight: 54, alignItems: "center", justifyContent: "center", gap: 2, borderRadius: RADIUS.tray - PAD }}>
      <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Glyph size={22} color={c[tone]} weight={isFocused ? "fill" : "regular"} />
        {count > 0 ? (
          <View style={{ position: "absolute", left: 14, top: -6, minWidth: 18, height: 18, paddingHorizontal: 5, borderRadius: RADIUS.pill, alignItems: "center", justifyContent: "center", backgroundColor: c["nav-fg-strong"] }}>
            <Txt type="meta" weight={800} allowFontScaling={false} style={{ fontSize: 11, lineHeight: 14, color: c.nav }}>{count > 99 ? "99+" : String(count)}</Txt>
          </View>
        ) : null}
      </View>
      <Txt type="meta" weight={700} tone={tone} numberOfLines={1} allowFontScaling={false} adjustsFontSizeToFit minimumFontScale={0.8} style={{ fontSize: size, lineHeight: size + 4 }}>{label}</Txt>
    </Pressable>
  );
}
