import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

// DAST finding (rule 10044 "Big Redirect"): a server-component redirect()
// sends the 307 with Next's error HTML shell as the body; a middleware
// redirect goes out with an empty body. The plain-text body carries an
// explicit Content-Type (ZAP rule 10019).
export function middleware(request: NextRequest) {
  if (request.nextUrl.pathname === '/') {
    const response = NextResponse.redirect(new URL('/staff/login', request.url));
    response.headers.set('Content-Type', 'text/plain; charset=utf-8');
    return response;
  }
  return NextResponse.next();
}

export const config = { matcher: ['/'] };
