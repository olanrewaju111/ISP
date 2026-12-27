# Nginx Proxy Manager deployment (application + SeaweedFS)

This deployment uses **Nginx Proxy Manager (NPM)** as the public HTTPS edge. It does not replace NPM with a standalone Nginx container. The small Nginx container named `seaweedfs-s3-proxy` is a separate, private S3 protocol gateway used only by the application.

## Existing NPM host configuration

The NPM Compose project is separate from the myWorldConnect application project. The recorded host configuration is:

- Compose file: `/opt/myworldconnect/npm/docker-compose.yml`
- Compose service: `npm`
- Container: `myworldconnect-npm`
- Image: `jc21/nginx-proxy-manager:latest`
- HTTP: `80:80`
- HTTPS: `10.22.32.10:443:443` and `10.255.240.2:443:443`
- Admin UI: `127.0.0.1:81:81`
- Timezone: `Africa/Lagos`
- Persistent mounts: `./data:/data` and `./letsencrypt:/etc/letsencrypt`

These values are recovered from the previously supplied Compose file, not a live inspection of the host. Preserve the existing listener bindings, volumes, environment and restart policy during the network change.

## Network contract and isolation

The NPM service must share only the dedicated edge network with the application:

- NPM network: `myworldconnect-proxy` (Compose network key `npm-network` in the NPM project).
- Application network: external Docker network `myworldconnect-proxy`.
- Application listener: container port `3000`; NPM upstream is `app:3000`.

The previously supplied NPM Compose configuration also attached NPM to `heedfx_default` using a static address. **Remove that attachment from NPM.** It is not needed for proxying once the application is attached to `myworldconnect-proxy`, and it gives the edge proxy unnecessary network-level reachability into the application stack's default network (which includes internal services). Do not attach NPM to PostgreSQL, Redis, `seaweedfs-backend`, or `seaweedfs-client`.

The NPM project should retain its existing network definition and attach its actual service key, `npm`, to it:

```yaml
services:
  npm:
    networks:
      - npm-network

networks:
  npm-network:
    name: myworldconnect-proxy
    driver: bridge
```

This is the intended network membership after removing the `heedfx-network` service attachment and its top-level external network declaration. Preserve the rest of the NPM Compose file. Do not rename the service or container.

The application must also join `myworldconnect-proxy`. The repository-root `docker-compose.yml` already declares this external network for the app. If using the alternative core stack, include the repository override:

```bash
docker compose \
  -f infra/production/docker-compose.yml \
  -f infra/production/docker-compose.npm.yml \
  config --quiet

docker compose \
  -f infra/production/docker-compose.yml \
  -f infra/production/docker-compose.npm.yml \
  up -d
```

The override adds the app to the external `myworldconnect-proxy` network while retaining its existing default and private SeaweedFS client networks. Do not run the root and core Compose stacks together; both use the `heedfx` project name.

Do not use `docker compose down` for either project. Recreate only the project whose configuration is intentionally changed, during a planned change window. A one-time `docker network connect` is not a substitute for a persistent Compose network declaration.

## NPM Proxy Host

Create a Proxy Host for each application hostname that should be served:

- **Domain Names:** the exact public or private application hostname.
- **Scheme:** `http`.
- **Forward Hostname / IP:** `app`.
- **Forward Port:** `3000`.
- **Websockets Support:** enabled.
- **Block Common Exploits:** enabled.
- **SSL:** select the certificate matching the hostname; enable Force SSL and HTTP/2 after certificate validation. Enable HSTS only after HTTPS is working for every relevant client and subdomain.

Do not forward to `127.0.0.1:3000` from inside the NPM container: that address is the NPM container itself. Do not publish the app on a public host interface. The repository-root Compose stack binds the app to host loopback only (`127.0.0.1:${HFX_APP_PORT:-3000}:3000`); the alternative core production stack does not publish the app port. In either case, NPM reaches the app over the shared Docker network at `app:3000`.

In the Proxy Host **Advanced** field, use only these upload/timeout/buffering directives (NPM supplies the proxy location and standard forwarding headers):

```nginx
client_max_body_size 3m;
proxy_read_timeout 60s;
proxy_send_timeout 60s;
proxy_buffering off;
```

The application uses `X-Real-IP` as the client address for rate limiting. Verify the generated NPM proxy configuration overwrites it with the connection's actual client address:

```nginx
proxy_set_header X-Real-IP $remote_addr;
```

Do not trust a browser-supplied `X-Real-IP` or `X-Forwarded-For` value, and do not configure NPM to append an untrusted client-provided chain as the source of truth. Keep the app reachable only through NPM and explicitly trusted operator paths; restrict membership of `myworldconnect-proxy` to the edge proxy and services that genuinely require it.

## SeaweedFS boundary

- The application talks to `http://seaweedfs-s3-proxy:8333` over the private `seaweedfs-client` network.
- `seaweedfs-s3-proxy` bridges only the internal SeaweedFS backend and the application storage network.
- Do not attach NPM to `seaweedfs-backend` or `seaweedfs-client`.
- Do not create NPM Proxy Hosts for SeaweedFS master, filer, volume, admin, or S3 endpoints.
- Do not publish SeaweedFS ports on the host or expose the S3 gateway as a public hostname.
- Creative downloads remain same-origin through `/api/ads/creative/<generated-key>`; NPM proxies that request to the application like any other app route. S3 credentials never reach the browser.

The separate `infra/seaweedfs/s3-proxy.conf` must continue preserving the incoming `Host` header because it participates in AWS Signature V4 canonicalization. Do not replace that internal gateway with NPM.

## Acceptance checks before production traffic

1. Confirm NPM and `app` are both attached to `myworldconnect-proxy`; verify NPM resolves `app`.
2. Confirm NPM is **not** attached to `heedfx_default`, PostgreSQL, Redis, `seaweedfs-backend`, or `seaweedfs-client`.
3. From the shared network, request `http://app:3000/api/health` and confirm a successful health response.
4. Through every configured hostname, verify valid TLS, redirect to HTTPS, login, cookie persistence, logout and session expiry. Keep `AUTH_COOKIE_SECURE=true` for HTTPS production.
5. Confirm NPM overwrites `X-Real-IP`: send requests from two known client IPs through the edge and verify rate-limit/audit attribution uses the actual client address. A direct request to the app with a forged `X-Real-IP` must not be possible from the public network.
6. Upload an allowed creative (up to 2 MiB), retrieve it through the same-origin creative route, and verify the returned bytes. Confirm oversized and invalid files are rejected.
7. Verify SeaweedFS master/filer/volume/admin/S3 ports are not published and cannot be reached from NPM's network.
8. Recreate the NPM container and confirm its shared-network attachment remains. Repeat the app health and creative upload/download checks.

A successful CI build is not a substitute for these checks on the actual NPM host. Do not change production proxy routing until a staging rehearsal passes.
