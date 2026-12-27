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

Both supported Compose stacks run a private, persistent SeaweedFS backend behind an Nginx S3-only gateway. The app shares a client network only with the gateway; SeaweedFS master, filer, volume and admin endpoints remain on a separate backend-only network. No SeaweedFS or proxy port is published on the host. The gateway preserves the original Host header for S3 Signature V4 validation. The application stores generated WebP objects in the configured `SEAWEEDFS_S3_BUCKET` and returns same-origin `/api/ads/creative/<generated-key>` URLs. S3 credentials are server-side only. The entrypoint starts SeaweedFS with the configured `-bucket`; mini provisions the bucket after its components are ready. The entrypoint waits for the actual filer bucket path before reporting healthy, because the filer readiness probe can succeed before post-start bucket provisioning finishes. It deliberately does not issue a second `s3.bucket.create` command: repeated creates can replace bucket metadata. S3 auto-create remains disabled, so the application cannot provision arbitrary buckets. It builds a mode-0600 S3 IAM config granting the app only bucket-scoped `Read` and `Write`; the app receives no bucket-administration permission. CI verifies writes to a separately provisioned foreign bucket are denied. The separate `WEED_ADMIN_PASSWORD` protects the SeaweedFS administration surface. The required `WEED_JWT_FILER_SIGNING_KEY` enables admin Bearer authentication for the filer IAM gRPC service; CI fails if SeaweedFS reports that service as unauthenticated.

- The initial Compose topology is **single-node SeaweedFS** using the official `chrislusf/seaweedfs:4.59_full` image and a named `seaweedfs-data` volume. This provides persistent S3-compatible object storage, not multi-node high availability. Add separate volume servers and redundant filer/master services before claiming node-level fault tolerance or scaling across hosts.
- Back up `seaweedfs-data` together with PostgreSQL. Restoring only the database leaves creative references without their objects; restoring only SeaweedFS leaves orphaned objects. A consistent backup requires a short write-quiescence window: stop `app` and `ad-creative-cleanup`, take a PostgreSQL custom-format dump, stop `seaweedfs`, archive its mounted `/data` volume, then restart the services. Keep the database dump, SeaweedFS archive, and `aduploads` archive under one timestamp/backup ID and verify checksums. Do not copy the live SeaweedFS data directory while it is writing.
- Restore drills must use a disposable Compose project with fresh volumes: restore the PostgreSQL dump, restore the matching SeaweedFS `/data` archive, start SeaweedFS and verify its health/bucket, then start the app and verify every migrated placement URL returns the expected image bytes. Also verify legacy `/uploads/ads/` paths from the matching `aduploads` archive. Never test restore over the only production volumes.

- The legacy `aduploads` volume remains mounted during migration so existing `/uploads/ads/` assets continue to work. Do not remove it until the migration is complete and rollback retention has expired.
- New uploads remain restricted to static PNG/JPEG/WebP input, 2 MB, 4096px / 16MP; they are decoded, metadata-stripped and re-encoded to WebP before S3 storage. The API validates the generated key, checks object existence before placement attachment, and serves the object through a same-origin application route. Browsers never receive storage credentials.
- Existing generated local creatives can be migrated with the isolated Compose runner. Dry run: `docker compose -p heedfx --profile maintenance run --rm storage-migrate`. Review the output, then apply: `docker compose -p heedfx --profile maintenance run --rm storage-migrate -- --apply`. When using the production Compose file, use `-f infra/production/docker-compose.yml` and the same `-p` project name as the running stack (`heedfx` on this deployment). The dedicated image includes Bun and the PostgreSQL Prisma client, mounts `aduploads` read-only, and is excluded from normal startup. The migration verifies downloaded object bytes against the source SHA-256 before updating database references and does not delete source files itself. Back up the `aduploads` volume before applying: the existing legacy cleanup job may remove now-unreferenced local files after its 30-day grace period, so retain the backup for rollback.
- Seed/sample assets that are committed under `public/uploads/ads/` remain served locally. The migration utility targets only generated `ad-<16 hex>.webp` files referenced by placements.
- The existing daily cleanup job only handles legacy local files. SeaweedFS orphan deletion is intentionally not enabled yet: object deletion must share a database lock with placement attachment/update so a concurrent attachment cannot commit a reference to an object that cleanup just removed. Unattached SeaweedFS objects are retained until that concurrency-safe cleanup gate is implemented and tested.
- The cleanup job still uses `HOTSPOT_ENFORCEMENT_CRON_SECRET`; keep it at least 32 characters, unique and private. Monitor `AD_CREATIVE_CLEANUP_FAILED` logs.

### Compose environment

Required in both Compose stacks:

- `SEAWEEDFS_S3_ACCESS_KEY` — independent application access key.
- `SEAWEEDFS_S3_SECRET_KEY` — independent application secret.
- `SEAWEEDFS_ADMIN_PASSWORD` — SeaweedFS admin password.
- `SEAWEEDFS_FILER_SIGNING_KEY` — independent 256-bit signing key; Compose maps it to `WEED_JWT_FILER_SIGNING_KEY` to require admin Bearer authentication for filer IAM gRPC.
- `SEAWEEDFS_S3_BUCKET` — defaults to `mwc-ad-creatives`.
- SeaweedFS and Nginx image references are pinned by immutable multi-platform digests in both Compose files and CI; they are intentionally not configurable through `.env`.
- `SEAWEEDFS_S3_REGION` — defaults to `us-east-1`.

Generate independent values, keep the `.env` file mode 0600, and never put credentials in browser code, logs, screenshots or Git. The app connects to the internal S3-only gateway at `http://seaweedfs-s3-proxy:8333`; the gateway forwards to SeaweedFS on the private backend network.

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
