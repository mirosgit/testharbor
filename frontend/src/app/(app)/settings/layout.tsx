"use client";

import { KeyRound, User, Users } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";

import { useIsAdmin } from "@/lib/me";
import { cn } from "@/lib/utils";

export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const isAdmin = useIsAdmin();
  const items = [
    { href: "/settings", label: "Profile", icon: User },
    { href: "/settings/tokens", label: "API tokens", icon: KeyRound },
    ...(isAdmin ? [{ href: "/settings/users", label: "Users", icon: Users }] : []),
  ];
  return (
    <main className="h-full overflow-y-auto">
      <div className="mx-auto grid max-w-5xl grid-cols-1 gap-6 p-4 sm:p-8 md:grid-cols-[180px_minmax(0,1fr)] md:gap-8">
        {/* Phones and small tablets: the sections are a row of pills under the title. */}
        <nav className="grid content-start gap-1" aria-label="Settings">
          <h1 className="mb-1 text-2xl font-medium md:mb-3">Settings</h1>
          <div className="-mx-4 flex gap-1 overflow-x-auto px-4 [scrollbar-width:none] md:mx-0 md:grid md:px-0">
            {items.map(({ href, label, icon: Icon }) => (
              <Link
                key={href}
                href={href}
                aria-current={pathname === href ? "page" : undefined}
                className={cn(
                  "flex shrink-0 items-center gap-2 rounded-md px-3 py-2 text-sm whitespace-nowrap text-muted-foreground hover:bg-muted hover:text-foreground",
                  pathname === href && "bg-muted font-medium text-foreground",
                )}
              >
                <Icon className="size-4" /> {label}
              </Link>
            ))}
          </div>
        </nav>
        <div className="min-w-0">{children}</div>
      </div>
    </main>
  );
}
