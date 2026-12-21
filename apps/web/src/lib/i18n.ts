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
  sendCode: 'Send code',
  code: 'Code',
  verify: 'Verify',
  profile: 'Profile',
  name: 'Name',
  bloodType: 'Blood type',
  allergies: 'Allergies',
  bookAppointment: 'Book an appointment',
  branch: 'Branch',
  doctor: 'Doctor',
  date: 'Date',
  pickSlot: 'Pick a slot',
  noSlots: 'No slots on this day',
  confirm: 'Confirm booking',
  booked: 'Booked',
  myAppointments: 'My appointments',
  cancel: 'Cancel',
  none: '—',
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
  sendCode: 'إرسال الرمز',
  code: 'الرمز',
  verify: 'تأكيد',
  profile: 'الملف الشخصي',
  name: 'الاسم',
  bloodType: 'فصيلة الدم',
  allergies: 'الحساسية',
  bookAppointment: 'حجز موعد',
  branch: 'الفرع',
  doctor: 'الطبيب',
  date: 'التاريخ',
  pickSlot: 'اختر الموعد',
  noSlots: 'لا توجد مواعيد في هذا اليوم',
  confirm: 'تأكيد الحجز',
  booked: 'محجوز',
  myAppointments: 'مواعيدي',
  cancel: 'إلغاء',
  none: '—',
};

export type MessageKey = keyof typeof en;

const dictionaries: Record<Locale, Record<MessageKey, string>> = { en, ar };

export function dirFor(locale: Locale): 'ltr' | 'rtl' {
  return locale === 'ar' ? 'rtl' : 'ltr';
}

export function translate(locale: Locale, key: MessageKey): string {
  return dictionaries[locale][key] ?? en[key];
}
