import { redirect } from 'next/navigation';

// DAST finding (rule 10044 "Big Redirect"): a prerendered redirect response
// carries the full HTML shell in the 307 body — render this page dynamically
// so the redirect goes out with an empty body.
export const dynamic = 'force-dynamic';

export default function Home() {
  redirect('/staff/login');
}
