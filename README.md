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

All settings are lines in one file: `dockgui.yml` in the data folder. Change them on the Settings page of DockGUI, or edit the file on disk; the page does nothing but edit that file. DockGUI follows the file, so a change applies without a restart.

| Setting               | Default       | Meaning                                                                                                           |
|-----------------------|---------------|-------------------------------------------------------------------------------------------------------------------|
| `stacks_dir`          | `/opt/stacks` | Folder that holds one folder per stack. Read at start                                                             |
| `port`                | `5080`        | Port to listen on (plain HTTP; TLS is the reverse proxy's job). Read at start                                     |
| `public_url`          |               | The address people type. Required for OIDC                                                                        |
| `oidc_issuer`         |               | Discovery URL of the provider. Setting it turns OIDC on                                                           |
| `oidc_client_id`      |               | Required with the issuer                                                                                          |
| `oidc_client_secret`  |               |                                                                                                                   |
| `oidc_group`          |               | If set, only members of this group get in                                                                         |
| `oidc_group_claim`    | `groups`      | Claim the groups are read from                                                                                    |
| `admin_password_hash` |               | Hash for the local admin; wins over one set at first login                                                        |
| `hide_local_login`    | `false`       | Remove the local admin login. Needs OIDC                                                                          |
| `update_check_hours`  | `6`           | How often the registries are asked whether images have changed, at most `596` (24 days). `0`: only on "Check now" |
| `update_hide_stopped` | `false`       | Show no update for a stack that is stopped, in DockGUI and in Home Assistant                                      |
| `mqtt_url`            |               | Address of an MQTT broker, `mqtt://host:1883` or `mqtts://…`. Setting it turns the Home Assistant integration on  |
| `mqtt_username`       |               |                                                                                                                   |
| `mqtt_password`       |               |                                                                                                                   |
| `mqtt_install`        | `false`       | Let the Install button in Home Assistant update a stack                                                           |
| `hook_pre_deploy` …   |               | [Webhooks](#webhooks) before and after a deploy, an update, a stop and a delete, eight in all                     |
| `hook_timeout_seconds`| `120`         | How long a webhook's answer is waited for, at most `3600`                                                         |

Register `<public URL>/auth/oidc/callback` as the redirect address with the provider.

The one thing that is not in the file is where the file is: the environment variable `DOCKGUI_DATA_DIR` (default `/data`) names the data folder. It holds the settings file, the session secret and the admin password hash if that was set at the first login.

### The settings file

DockGUI creates `dockgui.yml` in the data folder at its first start, as a copy of [dockgui.yml](dockgui.yml): it names every setting and sets none. To edit it on disk:

```bash
docker compose exec dockgui vi /data/dockgui.yml
```

To put a file you prepared elsewhere in its place, use `docker compose cp dockgui.yml dockgui:/data/dockgui.yml`.

- With `null`, with nothing behind the colon, or with the line left out, the default applies.
- DockGUI looks at the file every two seconds and goes on with what it says. Only `stacks_dir` and `port` wait for the next start; the Settings page says so when they differ from what runs.
- A file DockGUI cannot use (broken YAML, a setting it does not know, values that cannot work together) changes nothing while DockGUI runs: it keeps the settings it has, and the Settings page shows what is wrong. DockGUI does not start with such a file.
- The Settings page changes only the values. Comments and everything else in the file stay as they were written. It refuses to save what DockGUI could not run with.
- The Settings page never shows a secret that is set, only that it is set. It takes the admin password as a password and stores its hash. To create a hash by hand:

```bash
docker compose run --rm dockgui hash-password
```

Settings were environment variables up to version 0.1.7. They are no longer read, and DockGUI does not start while one of them is still set: it names the variables and the lines they become. Move each into the file, as `oidc_group` for `DOCKGUI_OIDC_GROUP`, and remove the variable.

## Update checks

DockGUI asks the registries whether the images in use have changed: it compares the digest of each running image with the digest its tag points to now. It does this every 6 hours and when you press "Check now". A stack with a newer image gets an "Update" badge; its Update button pulls and redeploys. DockGUI installs an update by itself only for a stack whose "Auto-update" switch is on.

- Not checked: images pinned to a digest, images built on the host, and services labelled `dockgui.update-check=false`.
- Auto-update is a switch next to the stack's Update button, off by default and kept as `auto_update: true` in the stack's `.dockgui.yaml`. With it on, every check (scheduled or "Check now") that finds a newer image is followed by what the Update button does. A stopped stack is left alone, because updating would start it.
- A check that fails (registry down, rate limit, no access) shows as "Check failed" with the reason, never as an update.
- Stacks that DockGUI does not manage are checked too. They get the badge but no button.
- With `update_hide_stopped: true`, a stack that is stopped shows no update: it is listed as "Stopped", without the badge. The registries are still asked about its images, so the badge is back as soon as the stack runs.

For private images DockGUI needs the registry logins. It reads the plain `auths` entries of Docker's config, which inside its container is `/root/.docker/config.json`. Mount the host's file there, read-only:

```yaml
    volumes:
      - /root/.docker/config.json:/root/.docker/config.json:ro
```

Logins kept in a credential store (`credsStore` in that file) cannot be read from inside the container. Public images need no login.

## Home Assistant

With `mqtt_url` set, DockGUI announces itself to Home Assistant over MQTT. Nothing has to be configured in Home Assistant beyond its MQTT integration on the same broker.

- Every stack with a service that is checked for updates becomes a device with one `update` entity, named like the stack. It speaks for all checked services of the stack: it shows an update as soon as one of them has a newer image, and says which.
- The entity shows the installed and the latest version as tag and short digest, for example `2.13@1a2b3c4d5e6f`, one per checked service.
- Topics are under `dockgui/<docker host name>/`.
- The Install button appears in Home Assistant only with `mqtt_install: true`. It updates the whole stack, like the Update button. It is off by default: with it on, anyone who can publish to the broker can trigger a pull and redeploy.
- With `mqtt_install: true` the device also has a switch "Auto-update", which is the stack's Auto-update switch in DockGUI: either one changes both. It comes with that setting because switching auto-update on has updates installed just as the Install button does.
- Stacks that DockGUI does not manage get a device too, but never an Install button or an Auto-update switch.
- With `update_hide_stopped: true`, the entity of a stopped stack stays in Home Assistant but shows no update until the stack runs again.
- If Home Assistant restarts, or DockGUI does, the entities come back by themselves. A stack that is deleted disappears from Home Assistant.
- Version 0.1.1 made an entity per service. DockGUI removes those from Home Assistant by itself when a newer version first connects to the broker.

## Webhooks

DockGUI can call an address before and after it does something to a stack, and waits for the answer. That is how something else gets its turn first: a Node-RED flow that takes a snapshot of the volumes before an update, for example.

| Setting                                | Called                                                                        |
|----------------------------------------|-------------------------------------------------------------------------------|
| `hook_pre_deploy`, `hook_post_deploy`  | around Deploy                                                                 |
| `hook_pre_update`, `hook_post_update`  | around Update, whoever starts it: a person, auto-update or Home Assistant     |
| `hook_pre_stop`, `hook_post_stop`      | around Stop                                                                   |
| `hook_pre_delete`, `hook_post_delete`  | around deleting a stack                                                       |

- Each is an `http://` or `https://` address. One that is not set is not called, and nothing waits.
- DockGUI sends a `POST` with a JSON body and waits up to `hook_timeout_seconds` for the answer.
- A "pre" hook decides: only an answer with a 2xx status lets the action run. Any other status, no answer in time, or no connection, and the stack is left alone. An update that auto-update started is tried again at the next update check.
- A "post" hook is called when the commands are through, also when they failed; `ok` and `exit_code` say how they ended. It is not called if the "pre" hook stopped the action, and not after DockGUI updates itself, because DockGUI is replaced in the middle of that.
- An update calls only the update hooks, not the deploy hooks as well. Start and Restart have no hooks.
- Each call is in the activity list like a command, shown as the `curl` that does the same, with the status and the answer as its output.

The body of `hook_pre_update`:

```json
{
  "event": "pre_update",
  "action": "update",
  "phase": "pre",
  "stack": "nextcloud",
  "dir": "/opt/stacks/nextcloud",
  "mode": "compose",
  "status": "running",
  "by": "auto-update",
  "host": "truenas",
  "services": [{ "name": "app", "image": "nextcloud:30", "update": "available" }],
  "volumes": ["nextcloud_data"],
  "binds": ["/mnt/tank/nextcloud/config"],
  "time": "2026-12-17T21:40:00.000Z"
}
```

- `by` is the name of the person, `auto-update` or `Home Assistant`.
- `status` and `services` are the stack as it was before the action; a "post" body repeats them and adds `"ok": true, "exit_code": 0`.
- `volumes` are the Docker volumes the stack's containers on this host mount, `binds` the host paths mounted into them. A stack that runs nothing has none.
- The address is the only secret there is: to keep others from calling your flow, put a token into its path or query.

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

`pnpm dev` starts three helpers in containers (a mock OIDC provider, an image registry on `localhost:5980` and an MQTT broker on `localhost:1884`), the server on port 5080 and the UI on `http://localhost:5173`. Settings and test logins for it are in [dev/dockgui.yml](dev/dockgui.yml), which is copied to `.dev/data/dockgui.yml` when there is none; that copy is the one the Settings page edits. Stacks go to `.dev/stacks`.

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
