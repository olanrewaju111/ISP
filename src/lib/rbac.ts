// RBAC per FR-IAM-002/003/007 — server-side permission checks + sidebar visibility
export type RoleCode =
  | "SUPER_ADMIN" | "ISP_ADMIN" | "FINANCE_MANAGER" | "NETWORK_ADMIN" | "MARKETING_MANAGER"
  | "SUPPORT_MANAGER" | "SUPPORT_AGENT" | "AGENT_MANAGER" | "AGENT" | "AUDITOR";

// Sidebar module keys (UI/UX spec §4.2)
export const SIDEBAR_MODULES = [
  "dashboard", "customers", "subscriptions", "products", "agents", "vouchers",
  "finance", "promotions", "fup", "network", "support", "advertising",
  "reports", "audit", "settings", "agent-portal",
] as const;
export type SidebarModule = (typeof SIDEBAR_MODULES)[number];

const ROLE_MODULES: Record<RoleCode, SidebarModule[]> = {
  SUPER_ADMIN: [...SIDEBAR_MODULES],
  ISP_ADMIN: ["dashboard", "customers", "subscriptions", "products", "agents", "vouchers", "finance", "fup", "network", "support", "reports", "audit"],
  FINANCE_MANAGER: ["dashboard", "finance", "reports", "audit"],
  NETWORK_ADMIN: ["dashboard", "network", "subscriptions", "customers", "reports"],
  MARKETING_MANAGER: ["dashboard", "products", "promotions", "advertising", "reports"],
  SUPPORT_MANAGER: ["dashboard", "support", "customers", "subscriptions", "reports"],
  SUPPORT_AGENT: ["support", "customers", "subscriptions"],
  AGENT_MANAGER: ["dashboard", "agents", "vouchers", "reports"],
  AGENT: ["agent-portal"],
  AUDITOR: ["audit", "reports"],
};

export function modulesForRole(role: RoleCode | string): SidebarModule[] {
  return ROLE_MODULES[role as RoleCode] ?? [];
}

export function canSeeModule(role: RoleCode | string, mod: SidebarModule): boolean {
  return modulesForRole(role).includes(mod);
}

// Server-side authorisation per FR-IAM-007
const ROLE_PERMISSIONS: Record<RoleCode, string[]> = {
  SUPER_ADMIN: ["*", "hotspot.device_rebind", "hotspot.service_bind"],
  ISP_ADMIN: ["dashboard.view", "customers.read", "customers.write", "services.write", "subscriptions.read", "subscriptions.write", "products.read", "products.write", "agents.read", "vouchers.read", "vouchers.generate", "vouchers.redeem", "finance.read", "network.read", "network.write", "support.read", "reports.view", "audit.view", "fup.write", "hotspot.device_rebind", "hotspot.service_bind"],
  FINANCE_MANAGER: ["dashboard.view", "customers.read", "subscriptions.read", "finance.read", "finance.fund", "finance.confirm", "finance.refund", "finance.invoice", "reports.view", "audit.view"],
  NETWORK_ADMIN: ["dashboard.view", "customers.read", "subscriptions.read", "network.read", "network.write", "reports.view", "fup.write", "hotspot.service_bind"],
  MARKETING_MANAGER: ["dashboard.view", "customers.read", "products.read", "products.write", "promotions.read", "promotions.write", "advertising.read", "advertising.write", "reports.view"],
  SUPPORT_MANAGER: ["dashboard.view", "customers.read", "customers.write", "subscriptions.read", "support.read", "support.write", "support.assign", "reports.view", "hotspot.device_rebind", "hotspot.service_bind"],
  SUPPORT_AGENT: ["customers.read", "subscriptions.read", "support.read", "support.write"],
  AGENT_MANAGER: ["dashboard.view", "agents.read", "agents.write", "vouchers.read", "vouchers.generate", "reports.view"],
  AGENT: ["agent.portal"],
  AUDITOR: ["audit.view", "reports.view"],
};

export function hasPermission(role: RoleCode | string, permission: string): boolean {
  const perms = ROLE_PERMISSIONS[role as RoleCode] ?? [];
  if (perms.includes("*")) return true;
  return perms.includes(permission);
}

/** Staff administration is a SUPER_ADMIN domain (FR-IAM-004/005): create users, assign roles, revoke sessions. */
export function isSuperAdmin(role: RoleCode | string): boolean {
  return role === "SUPER_ADMIN";
}

export const ROLE_PERMISSION_MAP = ROLE_PERMISSIONS;

/**
 * Expand the authoritative runtime policy into persisted role-permission rows.
 * SUPER_ADMIN's wildcard is represented by granting every catalogued code;
 * unknown codes fail seed/startup loudly rather than silently drifting.
 */
export function permissionCodesForSeed(role: RoleCode | string, catalogCodes: string[]): string[] {
  const configured = ROLE_PERMISSIONS[role as RoleCode];
  if (!configured) return [];
  const expanded = configured.includes("*") ? catalogCodes : configured;
  const missing = expanded.filter((code) => !catalogCodes.includes(code));
  if (missing.length) {
    throw new Error(`RBAC permission catalog is missing codes for ${role}: ${missing.join(", ")}`);
  }
  return [...new Set(expanded)];
}

export function assertPermission(role: RoleCode | string, permission: string): void {
  if (!hasPermission(role, permission)) {
    throw Object.assign(new Error(`Forbidden: requires '${permission}'`), {
      code: "FORBIDDEN",
      status: 403,
    });
  }
}


/** Derive navigation affordances from the same persisted grants used by API guards. */
const MODULE_PERMISSION_REQUIREMENTS: Record<SidebarModule, string[]> = {
  dashboard: ["dashboard.view"],
  customers: ["customers.read", "customers.write"],
  subscriptions: ["subscriptions.read", "subscriptions.write"],
  products: ["products.read", "products.write"],
  agents: ["agents.read", "agents.write"],
  vouchers: ["vouchers.read", "vouchers.generate", "vouchers.redeem"],
  finance: ["finance.read", "finance.fund", "finance.refund", "finance.confirm", "finance.invoice"],
  promotions: ["promotions.read", "promotions.write"],
  fup: ["fup.write"],
  network: ["network.read", "network.write", "hotspot.service_bind"],
  support: ["support.read", "support.write", "support.assign"],
  advertising: ["advertising.read", "advertising.write"],
  reports: ["reports.view"],
  audit: ["audit.view"],
  settings: ["settings.write"],
  "agent-portal": ["agent.portal"],
};

export function modulesForPermissions(permissions: string[]): SidebarModule[] {
  const grants = new Set(permissions);
  if (grants.has("*")) return [...SIDEBAR_MODULES];
  return SIDEBAR_MODULES.filter((module) =>
    MODULE_PERMISSION_REQUIREMENTS[module].some((permission) => grants.has(permission)),
  );
}
