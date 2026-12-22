// These checks mirror the API so mistakes show up before a request is sent. The API stays the source of truth.

export type Errors<K extends string> = Partial<Record<K, string>>;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SHORT_NAME = /^[A-Za-z0-9 ]+$/;

export interface TenantFields {
  name: string;
  shortName: string;
  ownerEmail: string;
}

export function validateTenant(fields: TenantFields): Errors<keyof TenantFields> {
  const errors: Errors<keyof TenantFields> = {};
  const name = fields.name.trim();
  const shortName = fields.shortName.trim();
  const email = fields.ownerEmail.trim();
  if (name.length < 2 || name.length > 40) errors.name = 'Use 2 to 40 characters.';
  if (shortName.length < 3 || shortName.length > 11 || !SHORT_NAME.test(shortName) || !/[A-Za-z]/.test(shortName)) {
    errors.shortName = 'Use 3 to 11 letters, numbers or spaces, with at least one letter.';
  }
  if (!EMAIL.test(email) || email.length > 254) errors.ownerEmail = 'Enter an email address such as owner@example.com.';
  return errors;
}

export const CONTACT_NAME_MAX = 60;

export function validateContactName(value: string): string | null {
  const name = value.trim().replace(/\s+/g, ' ');
  if (name.length === 0 || name.length > CONTACT_NAME_MAX) return `Enter a name of up to ${CONTACT_NAME_MAX} characters.`;
  return null;
}

export const MIN_PASSWORD = 10;

export const validNewPassword = (value: string): string | null => (value.length < MIN_PASSWORD ? `Use at least ${MIN_PASSWORD} characters.` : null);

export function validateEmail(value: string): string | null {
  return EMAIL.test(value.trim()) ? null : 'Enter a valid email address.';
}

function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if ((code < 32 && code !== 10) || code === 127) return true;
  }
  return false;
}

export function validateText(value: string, max: number): string | null {
  if (value.trim() === '') return 'Write a message.';
  if (value.length > max) return `Use at most ${max} characters.`;
  if (hasControlCharacter(value)) return 'Remove control characters. Line breaks are fine.';
  return null;
}

// A US number is a 10DLC sender, which needs the organization's brand and campaign. The API gives the same answer.
export const US_NUMBER_NEEDS_REGISTRATION =
  "A US number needs the organization's brand and campaign. Turn on the organization's registration or leave the US number off.";

export function validateUsNumber(options: { inheritCompliance: boolean; usNumber: boolean }): string | null {
  return options.usNumber && !options.inheritCompliance ? US_NUMBER_NEEDS_REGISTRATION : null;
}
