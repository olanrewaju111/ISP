# First administrator bootstrap

Use this procedure only when provisioning a genuinely empty ISP staff database.
It creates one `SUPER_ADMIN` and the corresponding system role. It does not
run `prisma/seed.ts` and does not insert demo customers, vouchers, NAS devices,
payments, wallets, or other sample records.

## Preconditions

- Deploy the code containing `scripts/bootstrap-admin.ts`.
- Apply the existing database migrations and generate the Prisma client using
  the production PostgreSQL schema as your deployment already requires.
- Confirm the staff `User` table is empty. The command independently enforces
  this check and refuses to run if even one staff user exists.
- Keep the app private while provisioning. Use a unique password of at least
  14 characters.

## Run inside the application container

From the deployment directory, enter the following in an interactive shell.
The password is read without echo and is not placed in shell history:

```bash
read -r -p "Administrator email: " BOOTSTRAP_ADMIN_EMAIL
read -r -p "Administrator full name: " BOOTSTRAP_ADMIN_NAME
read -r -s -p "Strong administrator password (14+ characters): " BOOTSTRAP_ADMIN_PASSWORD
printf '\\n'
export BOOTSTRAP_ADMIN_EMAIL BOOTSTRAP_ADMIN_NAME BOOTSTRAP_ADMIN_PASSWORD

docker compose exec \\
  -e BOOTSTRAP_ADMIN_EMAIL \\
  -e BOOTSTRAP_ADMIN_NAME \\
  -e BOOTSTRAP_ADMIN_PASSWORD \\
  app bun run admin:bootstrap

unset BOOTSTRAP_ADMIN_EMAIL BOOTSTRAP_ADMIN_NAME BOOTSTRAP_ADMIN_PASSWORD
```

The command hashes the password with the platform's current scrypt password
format, creates the `SUPER_ADMIN` role if absent, creates the first active
staff user, and writes an `INITIAL_SUPER_ADMIN_BOOTSTRAP` audit event in the
same serializable transaction. It prints the administrator email only; never
prints the password or password hash.

## Expected safeguards

- If any staff user already exists, bootstrap exits without changes. Use the
  authenticated Staff Administration workflow to add or recover staff instead.
- If the email is already registered, bootstrap exits without changes.
- A second concurrent bootstrap cannot create a second initial account because
  the operation uses a serializable transaction and the email uniqueness guard.
- Do not run the demo seed in production. `prisma/seed.ts` is intentionally
  non-idempotent and creates extensive fictional demo data with the shared
  `demo123` password.

After successful bootstrap, sign in through the staff console at `/console`,
confirm the SUPER_ADMIN role, then create any additional staff through Staff
Administration. Rotate the bootstrap password through the normal password
management process if it was temporarily shared with an operator.
