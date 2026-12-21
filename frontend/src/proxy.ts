import { NextResponse, type NextRequest } from "next/server";

// REPORTS_URL's host (read at run time): an origin that serves runs' reports and nothing else.
function reportsHost(): string | null {
  const url = process.env.REPORTS_URL?.trim();
  if (!url) return null;
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

export function proxy(req: NextRequest) {
  // No pages on the reports' origin (the backend refuses everything there but /r/ too).
  if (reportsHost() === req.headers.get("host")?.toLowerCase()) {
    return new NextResponse("Not found", { status: 404 });
  }
  // Cheap gate: without a session cookie, send page requests to /login.
  // The API itself validates the cookie (or Bearer token) on every request.
  const open = req.nextUrl.pathname === "/login" || req.nextUrl.pathname.startsWith("/invite/");
  if (!open && !req.cookies.has("th_session")) {
    const url = req.nextUrl.clone();
    url.pathname = "/login";
    url.search = `?next=${encodeURIComponent(req.nextUrl.pathname + req.nextUrl.search)}`;
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

export const config = {
  // Every page, the login and invite pages included (they are let through above). Not the API/docs proxies
  // or runs' reports (handled by the backend), nor static assets.
  matcher: ["/((?!api|docs|openapi.json|r/|_next|favicon.ico|.*\\.[a-z0-9]+$).*)"],
};
