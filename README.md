# DockGUI

A web UI for Docker Compose stacks, modelled on Dockge. A stack is a folder with a compose file; DockGUI only runs `docker` commands you could type yourself, and shows every one of them.

The design is in [docs/design.md](docs/design.md), the work list in [ROADMAP.md](ROADMAP.md). All three milestones are built: Compose core, Swarm, and update checks with Home Assistant.

## Run it

[compose.yaml](compose.yaml) runs DockGUI itself. Adjust the stacks folder, then:

```bash
docker compose up -d
```

It pulls the image that GitHub Actions publishes to `ghcr.io/tobiaskiehnlein/dockgui`. While that image is private, run `docker login ghcr.io` on the host first.

Open `http://<host>:5080`. The first login sets the local admin password.

DockGUI can update itself: keep its compose file in a folder inside the stacks folder, and use Update on the stack marked "This tool". Stop, restart and delete stay switched off there.

Mount the stacks folder at the same path inside the container as on the host. If the paths differ, DockGUI still works but warns on every stack that uses a relative bind mount.

## Settings

All settings are environment variables in DockGUI's own compose file.

| Variable                      | Default       | Meaning                                                                                                           |
|-------------------------------|---------------|-------------------------------------------------------------------------------------------------------------------|
| `DOCKGUI_STACKS_DIR`          | `/opt/stacks` | Folder that holds one folder per stack                                                                            |
| `DOCKGUI_DATA_DIR`            | `/data`       | Session secret, and the admin password hash if set at first login                                                 |
| `DOCKGUI_PORT`                | `5080`        | Port to listen on (plain HTTP; TLS is the reverse proxy's job)                                                    |
| `DOCKGUI_PUBLIC_URL`          |               | The address people type. Required for OIDC                                                                        |
| `DOCKGUI_OIDC_ISSUER`         |               | Discovery URL of the provider. Setting it turns OIDC on                                                           |
| `DOCKGUI_OIDC_CLIENT_ID`      |               | Required with the issuer                                                                                          |
| `DOCKGUI_OIDC_CLIENT_SECRET`  |               |                                                                                                                   |
| `DOCKGUI_OIDC_GROUP`          |               | If set, only members of this group get in                                                                         |
| `DOCKGUI_OIDC_GROUP_CLAIM`    | `groups`      | Claim the groups are read from                                                                                    |
| `DOCKGUI_ADMIN_PASSWORD_HASH` |               | Hash for the local admin; wins over one set at first login                                                        |
| `DOCKGUI_HIDE_LOCAL_LOGIN`    | `false`       | Remove the local admin login. Needs OIDC                                                                          |
| `DOCKGUI_UPDATE_CHECK_HOURS`  | `6`           | How often the registries are asked whether images have changed, at most `596` (24 days). `0`: only on "Check now" |
| `DOCKGUI_MQTT_URL`            |               | Address of an MQTT broker, `mqtt://host:1883` or `mqtts://…`. Setting it turns the Home Assistant integration on  |
| `DOCKGUI_MQTT_USERNAME`       |               |                                                                                                                   |
| `DOCKGUI_MQTT_PASSWORD`       |               |                                                                                                                   |
| `DOCKGUI_MQTT_INSTALL`        | `false`       | Let the Install button in Home Assistant update a stack                                                           |

Register `<public URL>/auth/oidc/callback` as the redirect address with the provider.

Create a password hash (it contains no `$`, so it is safe in a compose file):

```bash
docker compose run --rm dockgui hash-password
```

## Update checks

DockGUI asks the registries whether the images in use have changed: it compares the digest of each running image with the digest its tag points to now. It does this every 6 hours and when you press "Check now". A stack with a newer image gets an "Update" badge; its Update button pulls and redeploys. DockGUI never installs an update by itself.

- Not checked: images pinned to a digest, images built on the host, and services labelled `dockgui.update-check=false`.
- A check that fails (registry down, rate limit, no access) shows as "Check failed" with the reason, never as an update.
- Stacks that DockGUI does not manage are checked too. They get the badge but no button.

For private images DockGUI needs the registry logins. It reads the plain `auths` entries of Docker's config, which inside its container is `/root/.docker/config.json`. Mount the host's file there, read-only:

```yaml
    volumes:
      - /root/.docker/config.json:/root/.docker/config.json:ro
```

Logins kept in a credential store (`credsStore` in that file) cannot be read from inside the container. Public images need no login.

## Home Assistant

With `DOCKGUI_MQTT_URL` set, DockGUI announces itself to Home Assistant over MQTT. Nothing has to be configured in Home Assistant beyond its MQTT integration on the same broker.

- Every stack with a service that is checked for updates becomes a device with one `update` entity, named like the stack. It speaks for all checked services of the stack: it shows an update as soon as one of them has a newer image, and says which.
- The entity shows the installed and the latest version as tag and short digest, for example `2.13@1a2b3c4d5e6f`, one per checked service.
- Topics are under `dockgui/<docker host name>/`.
- The Install button appears in Home Assistant only with `DOCKGUI_MQTT_INSTALL=true`. It updates the whole stack, like the Update button. It is off by default: with it on, anyone who can publish to the broker can trigger a pull and redeploy.
- Stacks that DockGUI does not manage get a device too, but never an Install button.
- If Home Assistant restarts, or DockGUI does, the entities come back by themselves. A stack that is deleted disappears from Home Assistant.
- Version 0.1.1 made an entity per service. DockGUI removes those from Home Assistant by itself when a newer version first connects to the broker.

## Versions and releases

The [VERSION](VERSION) file holds the major and minor version, for example `0.1`. The patch number is not written down anywhere: every push to `main` is built by GitHub Actions and gets the next one, so the builds are `0.1.0`, `0.1.1`, `0.1.2` and so on. To start a new line, change the file to `0.2`; the patch number starts at 0 again.

Every build publishes:

- the image as `ghcr.io/tobiaskiehnlein/dockgui:<version>`, and again as `latest` and `sha-<commit>`
- a GitHub release `v<version>` that lists the commits since the release before it

The version that is running is shown next to the name at the top of the sidebar. An image built by hand, and `pnpm dev`, say `dev`. To stay on one version, put it in the compose file in place of `latest`.

## Development

Needs Node 24, pnpm and Docker Desktop. Development and tests only ever talk to the `desktop-linux` Docker context.

```bash
pnpm install
```

```bash
pnpm dev
```

`pnpm dev` starts three helpers in containers (a mock OIDC provider, an image registry on `localhost:5980` and an MQTT broker on `localhost:1884`), the server on port 5080 and the UI on `http://localhost:5173`. Settings and test logins for it are in [dev/dev.env](dev/dev.env). Stacks go to `.dev/stacks`.

```bash
pnpm test
```

Unit tests cover the pure logic. The integration suite deploys a small real stack on Docker Desktop and removes it again.

The Home Assistant integration has a check of its own, against a real Home Assistant in a container. It is not part of `pnpm test`, because it pulls the Home Assistant image (about 2 GB) and takes a few minutes:

```bash
pnpm ha-check
```

To check the container image itself:

```bash
docker --context desktop-linux compose -f dev/compose.image.yaml up -d --build
```

## Layout

- `server/src/engine`: everything that touches Docker or the stack files. It does not know about HTTP.
- `server/src/api.ts`: the tRPC router. `server/src/schema.ts` holds the zod schemas every input and event is defined by.
- `web`: the Vue app. It imports only the type of the router.
