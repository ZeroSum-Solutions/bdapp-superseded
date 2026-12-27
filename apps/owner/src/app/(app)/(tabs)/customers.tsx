import { router } from "expo-router";
import { PlusIcon } from "phosphor-react-native";
import { useState } from "react";
import { View } from "react-native";
import { usePages } from "../../../data/app";
import { useCustomers, useSettled } from "../../../data/customers";
import { CustomerRow } from "../../../ui/customer-row";
import { Btn, Card, Empty, ErrorNote, Field, Loading, Screen, Title, Tray, Txt, useTheme } from "../../../ui/kit";
import { SPACE } from "../../../ui/theme";

export default function Customers() {
  const { c } = useTheme(), [typed, setTyped] = useState(""), search = useSettled(typed.trim());
  const list = useCustomers(search), items = usePages(list.data?.pages), failed = list.isError && !list.isFetchNextPageError;
  return (
    <Screen testID="customers" refresh={() => list.refetch()}>
      <View style={{ gap: SPACE[2] }}><Title>Customers</Title><Txt tone="muted">Everyone you work with.</Txt></View>
      <View style={{ gap: SPACE[3] }}>
        <Field quiet label="Search customers" placeholder="Search name, email or phone" value={typed} onChangeText={setTyped} maxLength={200}
          autoCapitalize="none" autoCorrect={false} autoComplete="off" returnKeyType="search" clearButtonMode="while-editing" />
        <Btn label="Add a customer" icon={<PlusIcon size={18} weight="bold" color={c["primary-on"]} />} onPress={() => router.push("/customer/new")} />
      </View>
      <Tray title={search ? "Matches" : "All customers"}>
        {failed ? <ErrorNote error={list.error} retry={() => void list.refetch()} /> : null}
        {list.isPending ? <Card><Loading label="Loading customers" rows={5} /></Card>
          : items.length > 0 ? items.map((customer) => <CustomerRow key={customer.id} customer={customer} />)
          : failed ? null : search ? <Empty title="No customers match">Check the spelling, or add them as a new customer.</Empty>
          : <Empty title="No customers yet">Add your first customer to start a record.</Empty>}
        {list.isFetchNextPageError ? <ErrorNote error={list.error} retry={() => void list.fetchNextPage()} /> : null}
        {list.hasNextPage ? <Btn variant="secondary" label="Show more customers" busyLabel="Loading" busy={list.isFetchingNextPage} onPress={() => void list.fetchNextPage()} /> : null}
      </Tray>
    </Screen>
  );
}
