# DockGUI

A web UI for Docker Compose stacks, modelled on Dockge. A stack is a folder with a compose file; DockGUI only runs `docker` commands you could type yourself, and shows every one of them.

The design is in [docs/design.md](docs/design.md), the work list in [ROADMAP.md](ROADMAP.md). All four milestones are built: Compose core, Swarm, update checks with Home Assistant, and the pages for images, volumes and networks.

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

All settings are environment variables in DockGUI's own compose file. Each can also be set in a [settings file](#settings-file), which wins over the variable.

| Variable                      | Default       | Meaning                                                                                                           |
|-------------------------------|---------------|-------------------------------------------------------------------------------------------------------------------|
| `DOCKGUI_STACKS_DIR`          | `/opt/stacks` | Folder that holds one folder per stack                                                                            |
| `DOCKGUI_DATA_DIR`            | `/data`       | Session secret, the admin password hash if set at first login, and the settings file                              |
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
| `DOCKGUI_UPDATE_HIDE_STOPPED` | `false`       | Show no update for a stack that is stopped, in DockGUI and in Home Assistant                                      |
| `DOCKGUI_MQTT_URL`            |               | Address of an MQTT broker, `mqtt://host:1883` or `mqtts://…`. Setting it turns the Home Assistant integration on  |
| `DOCKGUI_MQTT_USERNAME`       |               |                                                                                                                   |
| `DOCKGUI_MQTT_PASSWORD`       |               |                                                                                                                   |
| `DOCKGUI_MQTT_INSTALL`        | `false`       | Let the Install button in Home Assistant update a stack                                                           |

Register `<public URL>/auth/oidc/callback` as the redirect address with the provider.

Create a password hash (it contains no `$`, so it is safe in a compose file):

```bash
docker compose run --rm dockgui hash-password
```

### Settings file

Every setting except the data folder can also come from `dockgui.yml` in the data folder. DockGUI creates that file at its first start, as a copy of [dockgui.yml](dockgui.yml): it names every setting and sets none. A file that is there is never changed. Edit it, then restart DockGUI:

```bash
docker compose exec dockgui vi /data/dockgui.yml
```

```bash
docker compose restart dockgui
```

To put a file you prepared elsewhere in its place, use `docker compose cp dockgui.yml dockgui:/data/dockgui.yml`.

- The names are those of the variables, in lower case and without `DOCKGUI_`: `oidc_group` for `DOCKGUI_OIDC_GROUP`.
- A value in the file wins over the variable. With `null`, or with the line left out, the variable applies, or else the default.
- `""` switches a setting off, even if the variable sets it.
- DockGUI reads the file when it starts, and does not start if the file names a setting it does not know.

## Update checks

DockGUI asks the registries whether the images in use have changed: it compares the digest of each running image with the digest its tag points to now. It does this every 6 hours and when you press "Check now". A stack with a newer image gets an "Update" badge; its Update button pulls and redeploys. DockGUI installs an update by itself only for a stack whose "Auto-update" switch is on.

- Not checked: images pinned to a digest, images built on the host, and services labelled `dockgui.update-check=false`.
- Auto-update is a switch next to the stack's Update button, off by default and kept as `auto_update: true` in the stack's `.dockgui.yaml`. With it on, every check (scheduled or "Check now") that finds a newer image is followed by what the Update button does. A stopped stack is left alone, because updating would start it.
- A check that fails (registry down, rate limit, no access) shows as "Check failed" with the reason, never as an update.
- Stacks that DockGUI does not manage are checked too. They get the badge but no button.
- With `DOCKGUI_UPDATE_HIDE_STOPPED=true`, a stack that is stopped shows no update: it is listed as "Stopped", without the badge. The registries are still asked about its images, so the badge is back as soon as the stack runs.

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
- With `DOCKGUI_MQTT_INSTALL=true` the device also has a switch "Auto-update", which is the stack's Auto-update switch in DockGUI: either one changes both. It comes with that setting because switching auto-update on has updates installed just as the Install button does.
- Stacks that DockGUI does not manage get a device too, but never an Install button or an Auto-update switch.
- With `DOCKGUI_UPDATE_HIDE_STOPPED=true`, the entity of a stopped stack stays in Home Assistant but shows no update until the stack runs again.
- If Home Assistant restarts, or DockGUI does, the entities come back by themselves. A stack that is deleted disappears from Home Assistant.
- Version 0.1.1 made an entity per service. DockGUI removes those from Home Assistant by itself when a newer version first connects to the broker.

## Images, volumes and networks

Below the stack list are three pages for the housekeeping that otherwise needs the docker CLI. Each lists what the host holds, how big it is, and which containers and stacks use it.

- An image, volume or network that nothing uses can be removed with the bin button in its row. A stopped container counts as a user.
- Each page has a cleanup: dangling images or all unused images, the build cache, unused anonymous volumes, unused networks. These are Docker's own `prune` commands.
- Every removal asks first. The dialog shows the command and what it will remove; for a named volume you type its name, because the data in it is gone afterwards.
- Not offered: removing anything that is in use, removing named volumes in bulk, `docker system prune`, and Docker's own networks.
- Removing all unused images also takes the images of stacks that are down. They are pulled again at the next deploy.
- "Remove unused networks" follows Docker, which counts only running containers. A network of a stopped stack is removed, and the stack then needs Deploy, not Start, to come back. The dialog marks such networks.
- On a swarm manager the pages show the node DockGUI runs on, not the whole swarm.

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

The cleanup buttons run Docker's `prune` commands, which must never run on a machine that holds other projects' data. So `pnpm test` never runs one. They have a check of their own, against a Docker daemon in a container that is started for the run and removed afterwards:

```bash
pnpm prune-check
```

It runs every cleanup on Docker 27 and on Docker 29 and compares what Docker removed with what the dialog would have listed. `pnpm prune-check 29-dind --serve` instead serves DockGUI on such a throwaway daemon at `http://localhost:5082` (after `pnpm build`), which is the only place to click a cleanup button during development.

To check the container image itself:

```bash
docker --context desktop-linux compose -f dev/compose.image.yaml up -d --build
```

## Layout

- `server/src/engine`: everything that touches Docker or the stack files. It does not know about HTTP.
- `server/src/api.ts`: the tRPC router. `server/src/schema.ts` holds the zod schemas every input and event is defined by.
- `web`: the Vue app. It imports only the type of the router.
