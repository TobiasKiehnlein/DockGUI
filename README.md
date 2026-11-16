# DockGUI

A web UI for Docker Compose stacks, modelled on Dockge. A stack is a folder with a compose file; DockGUI only runs `docker` commands you could type yourself, and shows every one of them.

The design is in [docs/design.md](docs/design.md), the work list in [ROADMAP.md](ROADMAP.md). Milestones 1 (Compose core) and 2 (Swarm) are built; update checks are not.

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

| Variable | Default | Meaning |
|---|---|---|
| `DOCKGUI_STACKS_DIR` | `/opt/stacks` | Folder that holds one folder per stack |
| `DOCKGUI_DATA_DIR` | `/data` | Session secret, and the admin password hash if set at first login |
| `DOCKGUI_PORT` | `5080` | Port to listen on (plain HTTP; TLS is the reverse proxy's job) |
| `DOCKGUI_PUBLIC_URL` | | The address people type. Required for OIDC |
| `DOCKGUI_OIDC_ISSUER` | | Discovery URL of the provider. Setting it turns OIDC on |
| `DOCKGUI_OIDC_CLIENT_ID` | | Required with the issuer |
| `DOCKGUI_OIDC_CLIENT_SECRET` | | |
| `DOCKGUI_OIDC_GROUP` | | If set, only members of this group get in |
| `DOCKGUI_OIDC_GROUP_CLAIM` | `groups` | Claim the groups are read from |
| `DOCKGUI_ADMIN_PASSWORD_HASH` | | Hash for the local admin; wins over one set at first login |
| `DOCKGUI_HIDE_LOCAL_LOGIN` | `false` | Remove the local admin login. Needs OIDC |

Register `<public URL>/auth/oidc/callback` as the redirect address with the provider.

Create a password hash (it contains no `$`, so it is safe in a compose file):

```bash
docker compose run --rm dockgui hash-password
```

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

`pnpm dev` starts a mock OIDC provider in a container, the server on port 5080 and the UI on `http://localhost:5173`. Settings and test logins for it are in [dev/dev.env](dev/dev.env). Stacks go to `.dev/stacks`.

```bash
pnpm test
```

Unit tests cover the pure logic. The integration suite deploys a small real stack on Docker Desktop and removes it again.

To check the container image itself:

```bash
docker --context desktop-linux compose -f dev/compose.image.yaml up -d --build
```

## Layout

- `server/src/engine`: everything that touches Docker or the stack files. It does not know about HTTP.
- `server/src/api.ts`: the tRPC router. `server/src/schema.ts` holds the zod schemas every input and event is defined by.
- `web`: the Vue app. It imports only the type of the router.
