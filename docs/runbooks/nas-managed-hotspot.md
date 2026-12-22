# myWorldConnect NAS-managed HotSpot configuration

The NAS database record managed in Admin → Network is the application source of truth for NAS code, RADIUS source IP, client-facing HotSpot address, vendor, site and operational status. RouterOS itself remains a separately configured appliance; changing its live settings is not automatic. Keep the RouterOS system identity (the NAS-Identifier sent to RADIUS in this deployment) exactly equal to the immutable NAS code in Admin. If the appliance identity differs, implement an explicit mapping rather than assuming the FreeRADIUS client shortname is the NAS-Identifier.

## Render the RouterOS login page

After creating/updating a MikroTik NAS in Admin and confirming it is ONLINE with a client-facing hotspotAddress, render the template from the same database record:

```sh
bun scripts/dev/render-mikrotik-hotspot-template.ts \
  --code BASE-MWC-CORE-RB5009 \
  --portal-origin http://hotspot.int.myworldconnect.com \
  --output /tmp/myworldconnect-login.html
```

Use the intended portal origin for the deployment. HTTP is supported only for the current HTTP-only staging arrangement; it does not provide confidentiality or integrity. Move to HTTPS before public production exposure. The generated file contains the DB-managed NAS code and no hardcoded deployment-specific NAS identifier. Upload it to the RouterOS HotSpot html-directory after reviewing the output. Re-render and reinstall it whenever the NAS code or portal origin changes.

The generator is read-only against the database. It refuses missing, offline, non-MikroTik or incomplete NAS records, and it never writes RouterOS configuration itself.

## FreeRADIUS client trust boundary

Production clients.conf contains only the explicitly configured physical NAS client. The broad 10.10.0.0/16 lab client is isolated in clients.lab.conf and mounted only by the lab Compose stack. Never mount the lab client file in production.

**Remaining integration gap:** production FreeRADIUS client trust is still provisioned from the production Compose environment/static client entry, not automatically synchronized from every Admin NAS record. Adding or changing a NAS in Admin alone does not yet update FreeRADIUS clients.conf. Do not treat an Admin NAS record as proof that RADIUS trusts the NAS. This needs a separately tested, atomic DB-to-FreeRADIUS client synchronization mechanism with unique per-NAS RADIUS secrets and validated reload/rollback before multi-NAS production use.
