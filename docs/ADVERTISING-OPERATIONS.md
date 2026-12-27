# Advertising operations: CRUD, creative upload and review

This runbook covers the myWorldConnect advertising console and the API journey. All management operations require the dedicated `advertising.write` permission; reading the console, analytics and billing requires `advertising.read`. Product permissions do not grant advertising administration.

## End-to-end journey

1. **Create advertiser** — `POST /api/advertising` with `action: CREATE_ADVERTISER`. The record starts as `PROSPECT`.
2. **Activate advertiser** — `UPDATE_ADVERTISER` with `status: ACTIVE`. Campaign creation is blocked until the advertiser is active.
3. **Create campaign** — `CREATE_CAMPAIGN` with CPM/CPC rate, optional budget, effective window and targeting. It starts as `PENDING_APPROVAL`.
4. **Create placement** — `CREATE_PLACEMENT` with a surface, name, creative text, optional uploaded image, public click target and rotation weight. It starts as `PENDING_APPROVAL`.
5. **Upload banner** — send multipart form data to `POST /api/ads/upload`, field name `file`. Accepted inputs are static PNG, JPEG and WebP, maximum 2 MB. Animated files are rejected. The server decodes and re-encodes to WebP, strips metadata, and enforces 4096px / 16MP dimension limits. Attach the returned `data.url` to the placement. External image URLs are not accepted for new placement writes.
6. **Approve placement** — a different advertising reviewer changes it to `ACTIVE`. The creative author cannot approve their own placement.
7. **Approve campaign** — a different reviewer changes the campaign to `APPROVED`; the campaign must contain at least one placement with creative text.
8. **Go live** — a non-creator changes the campaign to `LIVE`. Serving additionally requires an active advertiser, active placement, effective date window and remaining budget.
9. **Measure and bill** — the serving endpoints record rate-limited impression/click events and update placement counters. Analytics and billing read these records.

## Edit behaviour

- **Advertiser:** name, contact email and internal notes can be edited. Status changes remain constrained by the advertiser lifecycle.
- **Campaign:** pause a `LIVE` campaign before editing. Material edits to an `APPROVED` or `PAUSED` campaign revoke its approval and return it to `PENDING_APPROVAL`. Editing a `REJECTED` campaign resubmits it to `PENDING_APPROVAL`. The old approval stamps are cleared. `ENDED` campaigns cannot be edited.
- **Placement:** content edits are blocked while the parent campaign is `LIVE`; pause the campaign first. Changes to creative text, banner or click target return an already-reviewed placement to `PENDING_APPROVAL` and clear the previous approval stamp. A no-op save is rejected instead of creating a misleading update.
- CPM/CPC changes must supply a positive rate for the selected model. Budget and rates are stored as integer kobo; inputs with more than two decimal places or values outside the database integer range are rejected.

## Delete behaviour

Deletion is deliberately conservative because advertising records carry billing and approval history.

- An advertiser cannot be deleted while it has campaigns.
- A campaign cannot be deleted while it is `LIVE` or has placements. Delete eligible placements first.
- A placement cannot be deleted while its campaign is `LIVE` or if it has any impression/click history. Pause or reject served inventory instead; do not destroy the billing trail.
- Delete checks, row deletion and audit-log insertion run in one database transaction. The API re-checks dependencies at execution time; UI state is not treated as authorization.
- Successful deletion returns `{ ok: true, data: { deleted: "<id>" } }`. Validation failures return `{ ok: false, error: { code, message } }` with actionable guidance. Repeated deletion returns `NOT_FOUND`.

## Upload storage and operations

Production Compose stacks use private SeaweedFS S3 storage for new advertising creatives. The application reaches only the internal S3 gateway; SeaweedFS master, filer, volume and admin endpoints are not published. Legacy creatives remain on the `aduploads` Docker volume and are served from the same-origin `/uploads/ads/` path until an operator deliberately migrates them.

- Back up PostgreSQL, the `seaweedfs-data` volume, and the legacy `aduploads` volume as one recovery set. Restoring only the database or only the object volume can leave creative references unavailable.
- New uploads are decoded and re-encoded as WebP, capped at 2 MiB, and stored with generated object keys. S3 credentials are server-only and bucket-scoped; do not grant List or bucket administration to the app identity.
- The same-origin `/api/ads/creative/<generated-key>` route serves objects. External creative URLs remain suppressed for new writes to avoid third-party tracking and private-host requests.
- Successful uploads create an `AD_CREATIVE_UPLOAD` audit event. If the audit write fails, the upload path attempts a compensating object deletion and logs a storage error if compensation also fails.
- The operator-only `storage-migrate` Compose service supports dry-run by default and requires explicit `--apply` to switch database references. It reads the existing `aduploads` volume read-only, verifies SHA-256 after upload, and retains every source file. Review the dry-run output and a coordinated backup before applying.
- Example commands (from the repository root):
  - `docker compose --profile maintenance run --rm storage-migrate` — dry-run.
  - `docker compose --profile maintenance run --rm storage-migrate --apply` — explicit apply.
- The S3 orphan cleanup process is intentionally disabled. Do not enable object deletion until cleanup and placement attachment share a database-coordinated lock and concurrency tests prove there is no delete-vs-attach race.
- The initial SeaweedFS topology is single-node persistent storage, not HA. Multi-node availability, off-host backup retention, restore drills and image provenance verification are required before treating it as production-grade resilient storage.

## Operator-facing response messages

The console shows these outcomes after the API confirms the operation:

| Operation | Success message |
|---|---|
| Create advertiser | Advertiser created as PROSPECT; activate it before creating campaigns. |
| Create campaign | Campaign created as PENDING_APPROVAL; a second reviewer must approve it. |
| Create placement | Placement created as PENDING_APPROVAL; a second reviewer must approve it before serving. |
| Upload banner | Banner uploaded to the platform; the returned image path is attached to the creative. |
| Edit advertiser | Advertiser updated. |
| Edit campaign | Campaign updated; if the edit invalidated approval, it is returned to PENDING_APPROVAL for review. |
| Edit placement | Placement updated; creative changes return it to PENDING_APPROVAL for a second review. |
| Delete | The entity is deleted only after server-side dependency checks pass. |

Validation failures return the API's actionable `error.message` directly to the toast (for example, pause a LIVE campaign before editing, delete placements before deleting a campaign, upload the banner again if its file is missing, or retain a placement that has impression/click history). Authentication and permission failures remain friendly, and unexpected server failures do not expose stack traces or database internals.

## API actions

All CRUD and status actions use `POST /api/advertising`:

- `CREATE_ADVERTISER`, `UPDATE_ADVERTISER`, `DELETE_ADVERTISER`
- `CREATE_CAMPAIGN`, `UPDATE_CAMPAIGN`, `DELETE_CAMPAIGN`, `SET_STATUS`
- `CREATE_PLACEMENT`, `UPDATE_PLACEMENT`, `DELETE_PLACEMENT`, `SET_PLACEMENT_STATUS`

Upload uses `POST /api/ads/upload`. Public serving and tracking use `/api/ads/serve`, `/api/ads/[id]` and `/api/ads/[id]/click`. Keep the management endpoints behind authenticated staff sessions; never expose write permission to customer or agent roles.


## Billing integrity and audit

- The immutable impression/click event ledger is the billing source of truth. Placement counters are reconciled against event rows and shown as `RECONCILED` or `MISMATCH` in the billing console and CSV export. Investigate every mismatch before issuing or settling a statement; the API deliberately does not silently substitute counters for missing event rows.
- Campaign pricing model and CPM/CPC rates become immutable after the first impression or click. Create a new campaign to change the billing model without rewriting historical accrual.
- Advertiser, campaign and placement mutations write their audit event in the same database transaction. A failed mutation must not leave a success audit row, and a committed mutation must not lose its audit record.
