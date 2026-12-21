import { AppHeader, MobileTabBar } from "@/components/app-header";

export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-dvh flex-col">
      <AppHeader />
      <div className="min-h-0 flex-1">{children}</div>
      <MobileTabBar />
    </div>
  );
}
