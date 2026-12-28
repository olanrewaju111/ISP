export function hashPassword(pw: string): Promise<string>;
export function verifyPassword(pw: string, stored: string): Promise<boolean>;
export function isLegacyHash(stored: string): boolean;
