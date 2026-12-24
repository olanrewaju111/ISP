# myWorldConnect RouterOS HotSpot template

The stock `login.html` is intentionally parameterized. Do not edit NAS code or portal origin directly in the template.

## Render from the Admin-managed NAS record

After confirming the NAS exists in Admin → Network, is ONLINE, is a MikroTik, and has its client-facing `hotspotAddress`, run:

```sh
bun scripts/dev/render-mikrotik-hotspot-template.ts \
  --code BASE-MWC-CORE-RB5009 \
  --portal-origin https://hotspot.int.heedfx.com \
  --output /tmp/myworldconnect-login.html
```

Use the actual NAS code and portal origin for the target environment. The generator reads the DB row, substitutes `__MWC_NAS_CODE__` and `__MWC_PORTAL_ORIGIN__`, writes mode 0600, and refuses incomplete/offline/non-MikroTik records. It does not alter the database or RouterOS. Review the generated artifact, then upload it to the configured HotSpot html-directory. Re-render after changing the NAS code or portal origin.

The captive portal must use the canonical HTTPS hostname `https://hotspot.int.heedfx.com`. Do not render an `int.myworldconnect.com` or `gateway.int.heedfx.com` URL for the production captive page.

## Authentication flow

1. RouterOS sends the browser to the portal with NAS code, client MAC/IP, destination, CHAP ID and challenge.
2. The portal redeems/revalidates the voucher for the bound device/NAS.
3. The hand-back API calculates the RouterOS HTTP-CHAP response.
4. The browser POSTs the response to the registered NAS login endpoint.
5. RouterOS sends the RADIUS Access-Request; FreeRADIUS validates the challenge using the platform-returned `Cleartext-Password`.

The voucher password is never placed in a URL. The CHAP response is challenge-bound. HTTP-CHAP is legacy MD5 challenge-response, not a substitute for TLS.

See `docs/runbooks/nas-managed-hotspot.md` for the DB source-of-truth and remaining FreeRADIUS synchronization gap.
