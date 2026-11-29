// GET/PATCH /api/settings — FR-IAM-008/010, FR-NTF-007 configurable settings & templates
//
// §38 adversarial sweep:
//  - PATCH used to persist ANY string for ANY key. The funding_* keys
//    (§38) surface on the agent dashboard as the wallet payee details, so a
//    typo'd or pasted value would have shipped garbage straight to agents.
//    funding_* keys now go through validateFundingSetting: the account number
//    is canonicalised to bare 10 digits (NUBAN), free-text fields are
//    length-bounded, and an empty value = unpublish.
//  - PATCH never invalidated the getSetting 30s cache, so an admin edit was
//    invisible to every engine reading through getSetting (interim interval,
//    agent funding details, …) for up to 30 seconds — long enough to record a
//    payout against a just-corrected parameter in a same-desk workflow. Every
//    setting update now invalidates its key in the cache immediately.
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { invalidateSetting } from "@/lib/settings";
import { validateFundingSetting } from "@/lib/funding";

export async function GET(req: NextRequest) {
  return handle(async () => {
    // Security knobs (session timeout, secrets-adjacent config) and templates are
    // admin-domain: tighten from reports.view to settings.write (SUPER_ADMIN only).
    await requirePermission(req, "settings.write");
    const [settings, templates] = await Promise.all([
      // PORTAL rows hold live password-reset/verification OTPs (portal_verify:<email>)
      // — they are runtime state, not admin configuration, and must never leave the
      // server through the settings API (L5 sweep finding).
      db.systemSetting.findMany({ where: { category: { not: "PORTAL" } }, orderBy: [{ category: "asc" }, { key: "asc" }] }),
      db.notificationTemplate.findMany({ orderBy: { code: "asc" } }),
    ]);
    return ok({
      settings: settings.map((s) => ({ key: s.key, value: s.value, category: s.category, label: s.label, updatedBy: s.updatedBy, updatedAt: s.updatedAt })),
      templates: templates.map((t) => ({ id: t.id, code: t.code, channel: t.channel, subject: t.subject, body: t.body })),
    });
  });
}

export async function PATCH(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "settings.write");
    const body = await req.json();
    if (body.settingKey) {
      const key = String(body.settingKey);
      // funding_* payload guard BEFORE the row lookup: the validation error is
      // precise even if the row does not exist yet (the row is created lazily
      // by the reader, not by PATCH).
      let value: string;
      if (key.startsWith("funding_")) {
        const validated = validateFundingSetting(key, body.value);
        if (!validated.ok) throw new ApiError("VALIDATION", validated.reason);
        value = validated.value;
      } else {
        value = String(body.value);
      }
      const before = await db.systemSetting.findUnique({ where: { key } });
      if (!before) throw new ApiError("NOT_FOUND", "Setting not found", 404);
      const setting = await db.systemSetting.update({
        where: { key },
        data: { value, updatedBy: user.name },
      });
      // Same-request cache invalidation — an edit is visible to getSetting
      // consumers immediately, not at the end of the 30s cache window.
      invalidateSetting(key);
      await audit({ actor: user, action: "SETTING_UPDATE", entityType: "SystemSetting", entityId: setting.key, before: { value: before.value }, after: { value: setting.value } });
      return ok({ setting: { key: setting.key, value: setting.value } });
    }
    if (body.templateCode) {
      const t = await db.notificationTemplate.update({
        where: { code: String(body.templateCode) },
        data: { subject: body.subject ?? undefined, body: body.body ?? undefined },
      });
      await audit({ actor: user, action: "TEMPLATE_UPDATE", entityType: "NotificationTemplate", entityId: t.code, after: { subject: t.subject } });
      return ok({ template: { code: t.code } });
    }
    throw new ApiError("VALIDATION", "settingKey or templateCode required");
  });
}
