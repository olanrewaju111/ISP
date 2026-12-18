export function hashPassword(pw: string): string;
export function verifyPassword(pw: string, stored: string): boolean;
export function isLegacyHash(stored: string): boolean;
