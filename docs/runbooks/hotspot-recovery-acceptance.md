# Hotspot recovery maintenance and acceptance

## Expired challenge cleanup

The public recovery request endpoint does not run a global cleanup query. Expired
challenge cleanup is a separate, bounded task. Each invocation removes at most
5,000 challenges, in batches of 500, and retains challenges for at least 24
hours after creation. Device credentials are not deleted by this task.

For the current host deployment, install this cron entry for the application
service account (adjust the Bun binary path if needed):

```cron
*/15 * * * * cd /opt/myworldconnect/ISP && /usr/bin/bun run maintenance:hotspot-recovery-cleanup >> /var/log/myworldconnect/hotspot-recovery-cleanup.log 2>&1
```

The command is safe to rerun. Monitor its JSON summary and non-zero exit status.

## Recovery acceptance test

Run only against a disposable or staging database. The selected portal user must
be verified and active, and the selected ACTIVE HOTSPOT service must be attached
to an ONLINE MikroTik NAS with a private `hotspotAddress`.

```bash
HOTSPOT_RECOVERY_TEST_EMAIL='verified-test-user@example.test' \
HOTSPOT_RECOVERY_TEST_MAC='AA:BB:CC:DD:EE:FF' \
HOTSPOT_CREDENTIAL_ENCRYPTION_KEY='<64 hex characters>' \
HOTSPOT_RECOVERY_PEPPER='<at least 32 bytes>' \
bun run test:integration:hotspot-recovery
```

This exercises concurrent OTP verification, one-time credential rotation,
revocation of the previous credential, PAP-side password validation and
RouterOS CHAP handback. It never prints the generated password.

For the full RADIUS and accounting leg, start the lab NAS simulator with the
selected NAS code and matching client MAC, configure it to use the lab
FreeRADIUS instance, and additionally set:

```bash
HOTSPOT_RECOVERY_TEST_NAS_SIM_URL='http://127.0.0.1:8080'
```

The optional wire leg checks a recovered credential through PAP Access-Request,
rejects the previous credential, waits for Accounting-Start/Interim, sends a
RADIUS CoA disconnect, and verifies Accounting-Stop.

Do not run this acceptance test against production: it intentionally rotates
the selected service's device credential and disconnects its lab session.
