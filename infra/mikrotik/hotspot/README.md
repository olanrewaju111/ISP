# myWorldConnect RouterOS HotSpot CHAP hand-back

This folder contains the RouterOS `login.html` entry page used by the external myWorldConnect captive portal.

## What it does

1. RouterOS serves `login.html` for an unauthenticated hotspot client.
2. The page forwards the configured NAS code, client MAC/IP, original destination, CHAP ID and CHAP challenge to the public myWorldConnect `/hotspot` page.
3. The customer enters a voucher. The portal redeems/revalidates it and requests a server-generated RouterOS HTTP-CHAP response.
4. The browser POSTs `username`, the challenge-bound `password` response, and destination to the registered router's `/login` endpoint.
5. RouterOS sends the RADIUS Access-Request. FreeRADIUS verifies CHAP using the platform-returned `Cleartext-Password`.

The voucher password is not put in a URL. The challenge response is bound to the current RouterOS challenge.

## Required deployment values

Before uploading, replace `__MWC_PUBLIC_PORTAL_ORIGIN__` with the public HTTPS origin serving this app, without a trailing slash. Use a hostname that unauthenticated hotspot clients can resolve; do not use an internal-only hostname.

The `nas` parameter uses the explicit `__MWC_NAS_CODE__` placeholder. Replace it with the exact registered NAS code (expected `NAS-LKK-01` for the configured physical client); do not change the RouterOS system identity just to satisfy this field. The NAS database record must resolve that code. Its `ipAddress` is the NAS RADIUS source IP (for example `10.22.32.1`); its separate `hotspotAddress` must be the private client-facing HotSpot gateway address (for example `10.32.0.1`). The hand-back POST target is built only from `hotspotAddress`.

## RouterOS deployment

1. Keep the HotSpot profile on `login-by=http-chap`; do not enable `http-pap` as a workaround.
2. In Network → NAS devices, set `HotSpot login address` to the private client-facing address (not the RADIUS source IP). Replace `login.html` in the configured HotSpot HTML directory with this file after substituting the public origin.
3. Ensure the hotspot walled garden permits the public portal hostname over HTTPS before authentication. DNS for that hostname must also resolve for unauthenticated clients.
4. Verify that `__MWC_NAS_CODE__` was replaced with the exact registered NAS code.
5. Test from a fresh client: open an HTTP site, enter a valid voucher, and confirm the browser POST returns to the router `/login` endpoint.

## Security and limitations

- Do not set the HotSpot profile `dns-name` to an internal portal hostname merely to make this redirect work.
- The endpoint validates the voucher/device/NAS again and builds the POST target from the registered NAS record; it does not accept an arbitrary client-supplied login URL.
- `http-chap` is legacy MD5 challenge-response, not a substitute for TLS. The portal must be served over HTTPS.
- This template still requires deployment-specific hostname, NAS identity, walled-garden and physical-router validation before production use.
