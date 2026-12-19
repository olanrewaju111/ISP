# Hotspot device recovery

## Behaviour

The captive portal can recover an already-registered hotspot device without revealing or reusing the original voucher code.

1. Customer enters the email address on their verified customer portal identity.
2. Server matches the account to the HOTSPOT service whose canonical network identity is the current device MAC.
3. A 6-digit OTP is sent through the existing Commtunnel delivery service. The public request response is identical whether the account/device matched or not.
4. A valid OTP can be used once, within 10 minutes, with at most five failed attempts.
5. The server issues a random per-device RADIUS username/password. The password is returned once and is never stored in browser storage or placed in a URL.
6. The previous active credential for that service/device is revoked transactionally. The original voucher, subscription, expiry, paid allowance, rollover, promo balance and accounting history are unchanged.
7. The browser uses the current RouterOS CHAP challenge to post a CHAP response to the registered NAS. RADIUS rechecks the credential, service/account status, device MAC, NAS binding, subscription entitlement and data allowance.

Recovery is intentionally device-bound. It does not transfer service to a replacement MAC. A future device-transfer feature must use a separately verified workflow and explicit audit trail.

## Required secrets

Generate a dedicated 32-byte AES-256 key:

```sh
openssl rand -hex 32
```

Set it as `HOTSPOT_CREDENTIAL_ENCRYPTION_KEY` in the deployment secret store / `.env`. Keep it stable and back it up securely. Losing this key makes already-issued credentials unusable; rotating it requires an explicit credential re-encryption or recovery plan.

`HOTSPOT_RECOVERY_PEPPER` is optional. If omitted, the recovery OTP HMAC uses `RADIUS_REST_SECRET`. If configured, generate a separate high-entropy value (at least 32 bytes) and keep it stable while OTPs are outstanding.

The application Compose service passes both variables into the app container. Do not expose either value to the browser, logs or source control.

## API

- `POST /api/hotspot/recovery/request`: `{ email, mac }`. Always returns the same accepted response to prevent account/device enumeration.
- `POST /api/hotspot/recovery/verify`: `{ email, mac, code }`. On success, returns `credential.username` and `credential.password` once. Responses are `no-store`.
- `POST /api/hotspot/mikrotik/handback`: accepts `credentialUsername`, `credentialPassword`, MAC, registered NAS code and the RouterOS CHAP challenge. It returns only the challenge response and trusted NAS login action URL.

The credential password is an authentication secret. The client must keep it in memory only for the immediate hand-back and must not write it to localStorage, sessionStorage, analytics, URLs or logs.

## Deployment and validation

This change includes Prisma models and a migration. Apply the migration using the production PostgreSQL migration path before enabling the feature. Configure the encryption key before exposing recovery to customers. No production migration or deployment is performed by this PR.

After deployment, validate with a dedicated test customer and test hotspot device:
- request OTP for the exact registered email/MAC;
- confirm delivery, 10-minute expiry and five-attempt lockout;
- confirm wrong email, wrong MAC, wrong OTP and expired OTP fail;
- confirm successful recovery issues a new username and rotates the old credential;
- confirm the new credential authenticates using RouterOS CHAP and PAP;
- confirm a different MAC, NAS, suspended account, inactive service, expired subscription or exhausted data is rejected;
- confirm the subscription ID, purchase/activation/expiry timestamps, usage counters, rollover and accounting records are unchanged;
- confirm no voucher code or cleartext device password appears in URLs, logs, audit rows or notifications.

The CI cryptography tests cover randomized AES-GCM encryption, successful decryption, tamper rejection and keyed OTP digest stability. End-to-end RouterOS validation remains a staging/physical-NAS acceptance test.
