# MyWorldConnect Customer Mobile App (Phase 4)

Flutter application per TAD §4.4 (recommended technology: Flutter) implementing the
customer self-service experience defined in UI-UX §6: bottom navigation
Home / My Services / Buy / Wallet / Account, onboarding with contact verification,
plan purchase with scheduling, wallet funding through the payment provider adapter,
auto-renewal control, usage + FUP status, promotions, payments history and support.

## Prerequisites

- Flutter SDK 3.22+ (`flutter doctor`)
- The MyWorldConnect platform API running (this repo's Next.js app on port 3000)

## Configure the API base URL

The app talks only to `/api/mobile/*` (own-records access enforced server-side,
FR-CUS-010). Set the base URL at build time:

```bash
# Android emulator (host loopback):
flutter run --dart-define=API_BASE_URL=http://10.0.2.2:3000

# iOS simulator:
flutter run --dart-define=API_BASE_URL=http://localhost:3000

# Real device on the lab LAN:
flutter run --dart-define=API_BASE_URL=http://<platform-host-LAN-IP>:3000
```

## Build artefacts

```bash
flutter build apk --release --dart-define=API_BASE_URL=https://<production-or-preview-host>
flutter build ios --release --dart-define=API_BASE_URL=https://<production-or-preview-host>
```

## Demo credentials (seeded dev environment)

- Customer: `demo.customer@heedfx.test` / `demo-pass-2026` (verified contact)
- Self-registration also works: the register flow returns the verification code in
  the API response because no SMS/email provider is wired in this environment
  (dev delivery; production must deliver the code over the contact channel).

## Screens mapped to UI-UX §6

| Section | Screen |
| --- | --- |
| 6.2 navigation | `home_shell.dart` (bottom nav) |
| 6.3 onboarding | `welcome/login/register/verify_screen.dart` |
| 6.4 home | `home_tab.dart` |
| 6.5 services | `services_tab.dart`, `service_detail_screen.dart` |
| 6.6–6.7 buy | `buy_tab.dart` (plan list, service select, schedule, confirmation) |
| 6.8 wallet | `wallet_tab.dart` (overview, fund, history, transaction detail) |
| 6.9 auto-renewal | `service_detail_screen.dart` (confirmed toggle + explanation) |
| 6.10–6.11 usage/FUP | `usage_screen.dart` |
| 6.12 promotions | `promotions_screen.dart` |
| 6.13 payments | `payments_screen.dart` |
| 6.14 support | `support_screen.dart` (list, create, thread) |
