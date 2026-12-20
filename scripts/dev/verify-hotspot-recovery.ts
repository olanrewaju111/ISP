/**
 * Compatibility entry point for the canonical database-backed hotspot
 * recovery and RADIUS accounting acceptance journey.
 *
 * Run only against the disposable/staging database described in Runbook §45:
 *   HFX_HOTSPOT_RECOVERY_PEPPER=... HFX_HOTSPOT_CREDENTIAL_KEY=... \
 *   HFX_EXPOSE_OTP_IN_RESPONSE=1 bun scripts/dev/verify-hotspot-recovery.ts
 *
 * The canonical journey creates its own isolated customer/device/voucher,
 * exercises the current subscription-reference OTP flow, verifies concurrent
 * replay protection, cookie issuance, RouterOS CHAP hand-back, PAP/RADIUS
 * authorization, accounting continuity, rotation and revocation.
 */
import "./verify-register-to-portal";
