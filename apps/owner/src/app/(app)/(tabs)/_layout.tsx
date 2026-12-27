import { usePathname } from "expo-router";
import { TabList, Tabs, TabSlot, TabTrigger } from "expo-router/ui";
import { CalendarDotsIcon, ChatsCircleIcon, HouseIcon, SealCheckIcon, UserCircleIcon, UsersThreeIcon } from "phosphor-react-native";
import { useApprovalCount } from "../../../data/app";
import { Dock, DockBacking, DockItem } from "../../../ui/dock";

const TABS = [
  { name: "home", href: "/", label: "Home", icon: HouseIcon }, { name: "inbox", href: "/inbox", label: "Inbox", icon: ChatsCircleIcon },
  { name: "approvals", href: "/approvals", label: "Approvals", icon: SealCheckIcon },
  { name: "calendar", href: "/calendar", label: "Calendar", icon: CalendarDotsIcon },
  { name: "customers", href: "/customers", label: "Customers", icon: UsersThreeIcon }, { name: "account", href: "/account", label: "Account", icon: UserCircleIcon },
] as const;

export default function TabsLayout() {
  const path = usePathname(), waiting = useApprovalCount();
  return (
    <Tabs style={{ flex: 1 }}>
      <TabSlot style={{ flex: 1 }} />
      <DockBacking />
      <TabList asChild>
        <Dock count={TABS.length} index={Math.max(TABS.findIndex((t) => t.href === path), 0)}>
          {TABS.map(({ name, href, label, icon }) => (
            <TabTrigger key={name} name={name} href={href} asChild>
              <DockItem icon={icon} label={label} count={name === "approvals" ? waiting : 0} />
            </TabTrigger>
          ))}
        </Dock>
      </TabList>
    </Tabs>
  );
}
