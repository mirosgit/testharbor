"use client";

import { useQuery } from "@tanstack/react-query";
import {
  Anchor,
  Bot,
  ChevronsUpDown,
  KeyRound,
  LayoutDashboard,
  ListChecks,
  LogOut,
  PlayCircle,
  Settings,
  User,
  Users,
} from "lucide-react";
import Link from "next/link";
import { useParams, usePathname, useRouter } from "next/navigation";

import { ThemeToggle } from "@/components/theme-toggle";
import { api } from "@/lib/api";
import { useMe } from "@/lib/me";
import { cn } from "@/lib/utils";

import { Button } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";

export function AppHeader() {
  const params = useParams<{ projectId?: string }>();
  const pathname = usePathname();
  const router = useRouter();
  const projectId = params.projectId ? Number(params.projectId) : undefined;
  const { data: projects } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const { data: me } = useMe();
  const project = projects?.find((p) => p.id === projectId);

  const tabs = projectTabs(projectId);

  return (
    <header className="flex h-12 shrink-0 items-center gap-1 border-b bg-background px-2 sm:gap-2 sm:px-4">
      <Link
        href="/"
        className="flex size-9 shrink-0 items-center justify-center gap-1.5 font-semibold sm:mr-2 sm:size-auto"
        aria-label="TestHarbor"
      >
        <Anchor className="size-5 text-primary" />
        <span className={cn("hidden sm:inline", projectId && "sm:hidden xl:inline")}>TestHarbor</span>
      </Link>
      {projectId && (
        <>
          <span className="hidden text-muted-foreground xl:inline">/</span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              {/* On phones the tabs live in the bottom bar, so the project name gets the room. */}
              <Button variant="ghost" size="sm" className="h-9 min-w-0 shrink gap-1 font-medium md:h-8">
                <span className="truncate md:max-w-32 lg:max-w-48">{project?.name ?? "…"}</span>
                <ChevronsUpDown className="size-3.5 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-h-[60dvh] min-w-56 max-w-[calc(100vw-1rem)] overflow-y-auto">
              {projects?.map((p) => (
                <DropdownMenuItem key={p.id} onSelect={() => router.push(`/projects/${p.id}/cases`)}>
                  {p.name}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => router.push("/")}>All projects</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <nav
            className="ml-1 hidden min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] md:flex lg:ml-2"
            aria-label="Project"
          >
            {tabs.map((t) => (
              <Link
                key={t.href}
                href={t.href}
                className={cn(
                  "rounded-md px-2 py-1.5 text-sm whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground lg:px-3",
                  pathname.startsWith(t.href) && "bg-muted font-medium text-foreground",
                )}
              >
                {t.label}
              </Link>
            ))}
          </nav>
        </>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        <ThemeToggle className="size-9 md:size-8" />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" className="h-9 gap-2 px-2 md:h-8" aria-label="Account menu">
              <span className="flex size-6 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary">
                {(me?.name ?? "?").slice(0, 1).toUpperCase()}
              </span>
              <span className={cn("hidden max-w-40 truncate sm:inline", projectId && "sm:hidden lg:inline")}>{me?.name}</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-64 max-w-[calc(100vw-1rem)]">
            <DropdownMenuLabel className="font-normal">
              <div className="truncate font-medium">{me?.name}</div>
              <div className="truncate text-xs text-muted-foreground">
                {me?.email} · <span className="capitalize">{me?.role}</span>
              </div>
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => router.push("/settings")}>
              <User /> Profile
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => router.push("/settings/tokens")}>
              <KeyRound /> API tokens
            </DropdownMenuItem>
            {me?.role === "admin" && (
              <DropdownMenuItem onSelect={() => router.push("/settings/users")}>
                <Users /> Users
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={async () => {
                await api.logout();
                window.location.href = "/login";
              }}
            >
              <LogOut /> Sign out
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}

function projectTabs(projectId: number | undefined) {
  if (!projectId) return [];
  const base = `/projects/${projectId}`;
  return [
    { href: `${base}/dashboard`, label: "Dashboard", short: "Dashboard", icon: LayoutDashboard },
    { href: `${base}/cases`, label: "Test cases", short: "Cases", icon: ListChecks },
    { href: `${base}/runs`, label: "Test runs", short: "Runs", icon: PlayCircle },
    { href: `${base}/autotests`, label: "Autotests", short: "Autotests", icon: Bot },
    { href: `${base}/settings`, label: "Settings", short: "Settings", icon: Settings },
  ];
}

/** Phones: the project's sections as a bottom tab bar, within thumb's reach. */
export function MobileTabBar() {
  const params = useParams<{ projectId?: string }>();
  const pathname = usePathname();
  const tabs = projectTabs(params.projectId ? Number(params.projectId) : undefined);
  if (!tabs.length) return null;
  return (
    <nav
      aria-label="Project"
      className="grid shrink-0 grid-cols-5 border-t bg-background pb-[env(safe-area-inset-bottom)] md:hidden"
      data-testid="mobile-tabs"
    >
      {tabs.map(({ href, short, icon: Icon }) => {
        const active = pathname.startsWith(href);
        return (
          <Link
            key={href}
            href={href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "flex h-14 flex-col items-center justify-center gap-0.5 text-[11px] text-muted-foreground transition-colors",
              active && "font-medium text-primary",
            )}
          >
            <Icon className="size-5" strokeWidth={active ? 2.25 : 1.75} />
            {short}
          </Link>
        );
      })}
    </nav>
  );
}
