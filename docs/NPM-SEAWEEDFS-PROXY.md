# Nginx Proxy Manager deployment (application + SeaweedFS)

This deployment uses **Nginx Proxy Manager (NPM)** as the public HTTPS edge. It does not replace NPM with a standalone Nginx container. The small Nginx container named `seaweedfs-s3-proxy` is a separate, private S3 protocol gateway used only by the application.

## Network contract

The application is attached to the external Docker network `myworldconnect-proxy` and listens on container port `3000`. NPM must join that same network. Publish NPM's HTTP/HTTPS listener ports (80/443) as required, but keep its administration UI (normally port 81) restricted to loopback or a trusted VPN/management network. Do not expose the NPM administration interface to the public Internet. Configure the NPM container's Compose service with the external network so the attachment survives container recreation:

```yaml
services:
  nginx-proxy-manager:
    networks:
      - default
      - npm-proxy
      # retain any other networks already required by NPM
networks:
  npm-proxy:
    external: true
    name: myworldconnect-proxy
```

Create the shared network once if it does not exist. Run this on the common Docker host, not inside either project directory:

```bash
docker network create myworldconnect-proxy
```

In the **separate NPM Compose project**, add the external network to the existing NPM service (preserve its current networks, volumes, ports, database and environment). For the standard service name `app` used by the jc21 image, the shape is:

```yaml
services:
  app:
    networks:
      - default
      - myworldconnect-proxy
networks:
  myworldconnect-proxy:
    external: true
    name: myworldconnect-proxy
```

If the NPM service has a different Compose name, apply the network to that actual service. Recreate only the NPM project during a planned change window after checking its current configuration; do not use `docker compose down` and do not combine its Compose file with the myWorldConnect Compose file. A running container can be attached immediately with `docker network connect myworldconnect-proxy <npm-container-name>`, but that attachment alone is not persistent across container recreation.

The repository-root `docker-compose.yml` already attaches the application to this network. If using the alternative core stack, include the repository override file:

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

Do not run the root and core Compose stacks together; both use the `heedfx` project name.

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
2. From the shared network, request `http://app:3000/api/health` and confirm a successful health response.
3. Through every configured hostname, verify valid TLS, redirect to HTTPS, login, cookie persistence, logout and session expiry. Keep `AUTH_COOKIE_SECURE=true` for HTTPS production.
4. Confirm NPM overwrites `X-Real-IP`: send requests from two known client IPs through the edge and verify rate-limit/audit attribution uses the actual client address. A direct request to the app with a forged `X-Real-IP` must not be possible from the public network.
5. Upload an allowed creative (up to 2 MiB), retrieve it through the same-origin creative route, and verify the returned bytes. Confirm oversized and invalid files are rejected.
6. Verify SeaweedFS master/filer/volume/admin/S3 ports are not published and cannot be reached from NPM's network.
7. Recreate the NPM container and confirm its shared-network attachment remains. Repeat the app health and creative upload/download checks.

A successful CI build is not a substitute for these checks on the actual NPM host. Do not change production proxy routing until a staging rehearsal passes.
