import type { Metadata } from 'next';
import type { Locale } from '@/lib/i18n';
import { LanguageProvider } from '@/lib/language-provider';

export const metadata: Metadata = {
  title: 'Clinic Management',
  description: 'Clinic Management System — staff & patient portals',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  // Locale selection happens client-side (LanguageProvider); default AR for the target market.
  const locale: Locale = 'ar';
  return (
    <html lang={locale} dir={locale === 'ar' ? 'rtl' : 'ltr'}>
      <body style={{ margin: 0, fontFamily: 'system-ui, sans-serif' }}>
        <LanguageProvider>{children}</LanguageProvider>
      </body>
    </html>
  );
}
