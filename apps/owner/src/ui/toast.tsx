import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Txt, useTheme } from "./kit";
import { RADIUS, SPACE } from "./theme";

const Toasts = createContext<(message: string) => void>(() => undefined);
export const useToast = () => useContext(Toasts);
const SHOWN_MS = 5000;

export function ToastProvider({ children }: { children: ReactNode }) {
  const { c, shadow } = useTheme(), edge = useSafeAreaInsets(), [toast, setToast] = useState<{ message: string } | null>(null);
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  // An answer that comes after sign-out is not for whoever signs in next.
  const show = useCallback((message: string) => { if (!here.current) return; setToast({ message }); AccessibilityInfo.announceForAccessibility(message); }, []);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), SHOWN_MS);
    return () => clearTimeout(timer);
  }, [toast]);
  return (
    <Toasts value={show}>
      {children}
      {toast ? (
        <View pointerEvents="none" style={{ position: "absolute", top: edge.top + SPACE[2], left: SPACE[4], right: SPACE[4], alignItems: "center" }}>
          <View style={{ backgroundColor: c.nav, borderRadius: RADIUS.lg, paddingHorizontal: SPACE[5], paddingVertical: SPACE[3], boxShadow: shadow.raised }}>
            <Txt type="ui" tone="nav-fg-strong">{toast.message}</Txt>
          </View>
        </View>
      ) : null}
    </Toasts>
  );
}
