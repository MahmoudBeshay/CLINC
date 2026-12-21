/**
 * Minimal i18n for AR/EN with RTL support (no dependency).
 * If dictionaries grow past ~200 keys, replace with next-intl (record as ADR).
 */
export type Locale = 'ar' | 'en';

const en = {
  appTitle: 'Clinic Management',
  staffPortal: 'Staff',
  patientPortal: 'Patient',
  signIn: 'Sign in',
  signOut: 'Sign out',
  phone: 'Phone',
  password: 'Password',
  language: 'العربية',
} as const;

const ar: Record<keyof typeof en, string> = {
  appTitle: 'إدارة العيادة',
  staffPortal: 'الموظفون',
  patientPortal: 'المريض',
  signIn: 'تسجيل الدخول',
  signOut: 'تسجيل الخروج',
  phone: 'رقم الهاتف',
  password: 'كلمة المرور',
  language: 'English',
};

export type MessageKey = keyof typeof en;

const dictionaries: Record<Locale, Record<MessageKey, string>> = { en, ar };

export function dirFor(locale: Locale): 'ltr' | 'rtl' {
  return locale === 'ar' ? 'rtl' : 'ltr';
}

export function translate(locale: Locale, key: MessageKey): string {
  return dictionaries[locale][key] ?? en[key];
}
