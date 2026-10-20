const DEFAULT_COUNTRY_CODE = '57';
const MIN_DIGITS = 8;
const MAX_DIGITS = 15;
const COLOMBIA_MOBILE_LENGTH = 10;

/**
 * Normaliza un teléfono al formato E.164 (+573058792169).
 * Acepta formatos con espacios/paréntesis/guiones, prefijo 00,
 * código de país sin + (57...) y formato nacional colombiano (3001234567 / 03001234567).
 * Devuelve null si el número no puede interpretarse como E.164 válido.
 */
export function normalizePhoneE164(
  phone: string,
  defaultCountryCode: string = DEFAULT_COUNTRY_CODE
): string | null {
  if (!phone || typeof phone !== 'string') return null;

  const cleaned = phone.replace(/[\s().-]/g, '');
  if (!/^\+?\d+$/.test(cleaned)) return null;

  if (cleaned.startsWith('+')) {
    const digits = cleaned.slice(1);
    return digits.length >= MIN_DIGITS && digits.length <= MAX_DIGITS ? `+${digits}` : null;
  }

  if (cleaned.startsWith('00')) {
    const digits = cleaned.slice(2);
    return digits.length >= MIN_DIGITS && digits.length <= MAX_DIGITS ? `+${digits}` : null;
  }

  const expectedLength = defaultCountryCode.length + COLOMBIA_MOBILE_LENGTH;

  if (cleaned.startsWith(defaultCountryCode) && cleaned.length === expectedLength) {
    return `+${cleaned}`;
  }

  if (cleaned.startsWith('0') && cleaned.length === COLOMBIA_MOBILE_LENGTH + 1) {
    return `+${defaultCountryCode}${cleaned.slice(1)}`;
  }

  if (cleaned.length === COLOMBIA_MOBILE_LENGTH && cleaned.startsWith('3')) {
    return `+${defaultCountryCode}${cleaned}`;
  }

  return null;
}
