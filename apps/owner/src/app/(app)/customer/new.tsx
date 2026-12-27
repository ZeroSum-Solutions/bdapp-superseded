import { newContactOf } from "@zs/client";
import { router, useFocusEffect } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useCallback, useRef, useState, type ComponentProps } from "react";
import { KeyboardAvoidingView, Platform, View } from "react-native";
import { useAddCustomer } from "../../../data/customers";
import { wrongField, type FormField } from "../../../lib/customers";
import { Btn, Card, ErrorNote, Field, Screen, Tray, Txt } from "../../../ui/kit";
import { SPACE } from "../../../ui/theme";

// These are somebody else's details, so the phone does not offer the owner's own.
const FIELDS: readonly (ComponentProps<typeof Field> & { name: FormField })[] = [
  { name: "name", label: "Name", autoCapitalize: "words", autoComplete: "off", maxLength: 200 },
  { name: "email", label: "Email", keyboardType: "email-address", autoCapitalize: "none", autoCorrect: false, autoComplete: "off", maxLength: 254 },
  { name: "phone", label: "Phone", keyboardType: "phone-pad", autoComplete: "off", maxLength: 40, help: "With country code, like +1 212 555 0142." },
];

export default function NewCustomer() {
  const [form, setForm] = useState({ name: "", email: "", phone: "" }), sent = useRef(false), here = useRef(false), top = useHeaderHeight();
  // Off once the form is left or another page is over it: an answer then moves nobody (OA-14).
  useFocusEffect(useCallback(() => { here.current = true; return () => { here.current = false; }; }, []));
  const save = useAddCustomer(() => here.current);
  const wrong = wrongField(save.error);
  const submit = () => {
    if (sent.current) return; // A second tap before the button is off.
    sent.current = true;
    save.mutate(newContactOf(form), {
      onSuccess: ({ contact }) => here.current ? router.replace({ pathname: "/customer/[id]", params: { id: contact.id } }) : void (sent.current = false),
      onError: () => { sent.current = false; },
    });
  };
  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined} keyboardVerticalOffset={top}>
      <Screen dock={false} testID="customer-new">
        <Tray>
          <Card style={{ gap: SPACE[4] }}>
            <Txt tone="muted">An email or a phone number is enough. We check for an existing record first.</Txt>
            {FIELDS.map(({ name, ...field }) => (
              <Field key={name} {...field} value={form[name]} editable={!save.isPending} error={wrong === name ? save.error!.message : null}
                onChangeText={(text) => { setForm((f) => ({ ...f, [name]: text })); if (save.isError) save.reset(); }} />
            ))}
            {save.isError && !wrong ? <ErrorNote error={save.error} /> : null}
            <View><Btn label="Save customer" busyLabel="Saving" busy={save.isPending} onPress={submit} /></View>
          </Card>
        </Tray>
      </Screen>
    </KeyboardAvoidingView>
  );
}
