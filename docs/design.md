# DockGUI design

Agreed on 2026-11-13. The code is built from this document; when a decision changes, change it here first.

## Purpose

DockGUI is a web UI for Docker Compose stacks, modelled on Dockge. It is for one admin at home first and a company team later.

It keeps Dockge's layout and its files-on-disk model, and fixes what Dockge lacks:

- OIDC login
- a log viewer that is built for reading logs
- Docker Swarm support
- update checks with notifications and a Home Assistant integration

## Principles

1. **Files on disk are the only source of truth.** A stack is a folder with a compose file and an optional `.env`. There is no database of stacks. Edits made outside the UI (an editor, git) are picked up.
2. **Tool off, nothing lost.** DockGUI only runs commands a person could type, with no hidden preprocessing of compose files. Shutting it down leaves every stack manageable with the plain `docker` CLI.
3. **Show the work.** Every state-changing action is a `docker` CLI command, and every such command is visible in the UI.
4. **Configured like everything else.** All settings are lines in one YAML file in DockGUI's data folder. The settings page edits that file and keeps nothing of its own, so an edit on disk and one on the page are the same thing.

## Architecture

| Part | Choice |
|---|---|
| Language | TypeScript throughout, Node 24 |
| Repo | pnpm workspace with two packages: `server` and `web` |
| Frontend | Vue 3, Vite, Tailwind, shadcn-vue, CodeMirror (YAML), xterm.js (exec terminal only) |
| API | tRPC; zod schemas are the single definition of every input and event |
| Streaming | Typed tRPC streams for logs, status and command output; a raw WebSocket only for the exec terminal |
| Docker reads | Docker Engine API over the socket (status, events, logs, exec) |
| Docker writes | The `docker` CLI (`docker compose …`, `docker stack …`, `docker service …`) |
| Packaging | One container image: server, built UI, Docker CLI with the compose plugin |
| Network | Plain HTTP; TLS is the reverse proxy's job |

`web` imports only the *type* of the server's tRPC router. Nothing is declared twice and there is no code generation.

The server is a dedicated process that manages the host it runs on. It must stay runnable as an agent later: a main instance would call an agent's router with the same typed client. To keep that possible without building it now:

- every route carries a host ID (only `local` exists today);
- all Docker and file access sits behind one module (`server/src/engine`), which knows nothing about HTTP.

At startup the server asks the CLI which daemon it talks to (`docker context inspect`) and reads from that same socket. If the answer is not a local Unix socket, it refuses to start. Reads and writes can therefore never hit different daemons, and a shell whose Docker context points at a remote host cannot make DockGUI manage it.

The server has no build step: Node 24 runs the TypeScript sources directly.

Every read from the Docker API has a time limit of 10 seconds: for the answer to begin on streams (events, logs, exec), and for the whole answer on everything else. A daemon that is stuck on one container (an inspect that never returns) therefore cannot freeze the stack list. When Docker does not answer, the list keeps showing the stacks from disk with the last known status, and says that Docker is not answering. CLI commands have no time limit, because a pull may rightly take long; a stuck one blocks only its own stack's queue.

## Stacks on disk

```
<stacks>/
  <name>/
    compose.yaml      # also accepted: compose.yml, docker-compose.yml, docker-compose.yaml
    .env              # optional
    .dockgui.yaml     # optional marker: compose or swarm (written on a swarm manager), and auto_update
```

- The layout is Dockge's, so both tools can point at the same folder.
- Stack names allow lowercase letters, digits, `-` and `_`, and start with a letter or digit. That is Compose's own rule for project names, so the folder name is the project name. There is no rename in the UI.
- A compose file that sets its own `name:` still belongs to its folder: a running project is matched to a folder by name or by the folder it was started from.
- Changes on disk are found by polling the folders every 2 seconds while a browser is open.
- The first versions edit only the compose file and `.env`.
- DockGUI starts even when the stacks folder is mounted at a different path inside its container than on the host. It reads its own container's mounts to detect that, and then warns on any stack that uses a relative bind mount.

### External stacks

Stacks that run in Docker but have no folder in the stacks directory appear as read-only "external" entries: status, logs, and start, stop and restart, but no editing. DockGUI lists itself this way too.

- A stack here means a Compose project. A container started with plain `docker run` is not listed, and neither is DockGUI itself if it was started that way.
- On DockGUI's own stack only Update is offered, and only when it runs as a Compose project whose file is in the stacks folder. Everything else is disabled there: Stop and Delete would take the UI away, and a deploy from inside the container it replaces would kill the command half way.
- Update on its own stack pulls as usual, then hands `up` to a helper container from DockGUI's own image, which the daemon keeps alive while DockGUI is replaced: `docker run --rm --detach --name <stack>-self-update --volumes-from <own container> --env DOCKER_HOST --workdir <stack folder> --entrypoint docker <own image> compose up -d --remove-orphans`. `--volumes-from` gives the helper the Docker socket and the stack folder at the same paths.
- The page reconnects by itself after the update. The activity entry of the update is lost, because the activity list lives in memory. The helper removes itself, so its output is gone too; to see why an update did nothing, run the shown command without `--detach --rm`.
- Checked on 2026-11-16 on Docker Desktop: a DockGUI container that manages its own stack replaced itself with a newer image under the same tag, and the open page reconnected still signed in. Not checked: a swarm-mode DockGUI, which stays blocked.
- External stacks are addressed by name: `docker compose -p <name> start`, run in `/`.

## Deploy modes

A stack is deployed either as a **compose** project or as a **swarm** stack.

- On a host that is not a swarm manager (including swarm workers), every stack is compose, and nothing about modes is shown.
- On a swarm manager, each stack has a compose/swarm toggle. It can only be changed while nothing of the stack is running. New stacks default to swarm; the New stack dialog asks.
- A Compose stack that was only stopped still has its containers. Switching it to swarm asks first, then removes them with `docker compose down`. Volumes are kept.

### Resolving a stack's mode

1. The marker file `.dockgui.yaml`, which holds `mode: swarm` or `mode: compose`. Without a marker the mode is worked out by the next steps.
2. What Docker already runs under that name: a swarm stack or a compose project.
3. Keys only one side understands:
   - swarm: `deploy.placement`, `deploy.mode: global`, overlay networks, external secrets or configs;
   - compose: `build`, `container_name`, `depends_on`, `restart`, `network_mode`, `devices`.
4. Otherwise compose.

`deploy.replicas` is not a signal, because plain Compose honours it.

A mode found by steps 2 to 4 is shown as a guess, with its reason and a Confirm link. The marker is written only when the user creates the stack, toggles, confirms or deploys. The key lists in step 3 also drive a warning whenever the file does not fit the stack's mode; the warning names the offending keys.

- The marker records compose as well as swarm (the first design wrote it for swarm only). Otherwise choosing compose for a file with swarm keys would not stick: the next look at the file would guess swarm again.
- If the keys point both ways, the answer is compose, as in step 4.
- A marker can disagree with what Docker runs (someone deployed by hand). DockGUI says so, refuses to deploy the other way until the stack is stopped, and lets Stop, Restart and Delete act on what is actually running.
- On a host that is not a manager, a `mode: swarm` marker is left alone and the stack carries a note that it is deployed with Compose there.

### Action mapping

| Button | Compose | Swarm |
|---|---|---|
| Deploy | `docker compose up -d --remove-orphans` | export `.env`, then `docker stack deploy -c compose.yaml --with-registry-auth --prune --detach=true <name>` |
| Stop | `docker compose stop` | `docker stack rm --detach=false <name>` (files stay) |
| Restart | `docker compose restart` | `docker service update --force --detach <name>_<service>` per service |
| Update | pull, then up | the deploy command with `--resolve-image always` |
| Delete | `docker compose down`, then `rm -r <folder>` | `docker stack rm --detach=false <name>`, then `rm -r <folder>` |
| Validate | `docker compose config --quiet` | `docker stack config -c compose.yaml`, with `.env` exported and its output not recorded |

- The swarm commands that change services return at once (`--detach`), so a service that cannot start does not block the stack's queue. Progress shows in the task list instead. `stack rm` waits, so the stack really is down when the command ends.
- A stopped swarm stack is gone from Docker, so there is no Start; Deploy starts it again.
- Swarm adds a replica count per service: `docker service scale --detach <name>_<service>=<n>`. It changes the running service only. The next deploy applies the compose file again.
- Each service lists its tasks with the node they run on. The newest task of every slot is shown, with its error if it failed.
- A swarm stack that is deployed but has nothing running (failing, pending or scaled to zero) counts as partly running, not as stopped.
- A swarm stack without a folder is listed as external like a Compose project, but with Restart only: without its file DockGUI could not start it again after removing it.
- Logs and the terminal reach only containers on the node DockGUI runs on. Logs also include the containers swarm keeps from earlier tasks of the stack, so the history does not end at the last restart.
- Delete asks the user to type the stack name. Volumes are never removed. If nothing is deployed, `down` is skipped, so a stack with a broken compose file can still be deleted. Removing the folder runs as a visible command like everything else.
- `docker stack deploy` does not read `.env` by itself. DockGUI exports the values into the command's environment; by hand the user would do the same. Values are taken as written, without `${OTHER}` expansion inside `.env`. `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG` and `PATH` are never exported, so a stack's `.env` cannot point the command at another daemon.
- The compose file is never run through `docker compose config` on its way to `docker stack deploy`.
- One command runs at a time per stack. Later ones wait, and every open browser sees the same live output.

## Features

### Stack list

All stacks with live status, driven by Docker events. Published ports are clickable links.

### Editor

- YAML editor for the compose file and an editor for `.env`.
- Two buttons: **Save**, and **Deploy** (save, validate, deploy).
- Validation uses Docker's own config check (`docker compose config --quiet`) and shows errors inline. It blocks Deploy but never Save. It runs after each Save and before each Deploy, on the saved file, not while typing.
- If the file changes on disk while there are unsaved edits, a banner offers "reload" or "keep mine".

### Log viewer

Rendered as normal page lines, not a terminal emulator, with ANSI colours kept.

- per-service filter, search as you type, timestamps toggle, follow/pause, wrap toggle, download
- search highlights its hits and steps through them (Enter, Shift+Enter); it does not hide the other lines
- download saves the loaded lines
- opens with the last 1,000 lines and loads older ones on scroll-up
- keeps at most about 50,000 lines in the browser
- search and filter cover the loaded lines only

### Exec terminal

An interactive shell into a container of a stack. In swarm mode it works only for containers on the node DockGUI runs on; for others the button is greyed out with an explanation until agents exist.

### Activity drawer

One global drawer listing every CLI command DockGUI runs: working folder, full arguments, exit code, duration, live output, and who triggered it. It is filterable by stack. It shows `.env` variable names but never values, and keeps the last couple of hundred entries in memory. Read-only calls to the Docker socket are not listed.

## Images, volumes and networks

Three pages for the housekeeping that otherwise needs the docker CLI. They are reached from the sidebar, below the stack list, and have their own addresses: `/images`, `/volumes` and `/networks`.

### What the pages show

- **Images:** tags or "untagged", short ID, size, age, who uses it. An image that Docker calls dangling is marked as such.
- **Volumes:** name, driver, age, who uses it, the stack it belongs to, a mark for anonymous volumes, and its size.
- **Networks:** name, driver, scope, subnets, who uses it. Docker's own networks (`bridge`, `host`, `none`, `ingress`, `docker_gwbridge`) are listed, but DockGUI never offers to remove one.
- **Who uses it** names the containers, running or stopped, and their stack, with a link to the stack's page. For a network of the swarm it also names the services: a service whose tasks all run on other nodes has no container here, but still needs the network.
- The stack a volume or network belongs to is read from the labels that Compose and `docker stack` put on it, so it is known even when no container uses it.
- Each page has a text filter and "only unused". Images are ordered by size, largest first; volumes by name, with the anonymous ones last; networks by name.
- On a swarm manager the pages say that they show the node DockGUI runs on, not the swarm.

Sizes are Docker's own figures (`GET /system/df`): the total, what can be freed, and the size of each volume. Docker 29 adds the totals up itself; for older versions DockGUI adds the parts up the way `docker system df` does. Docker measures volumes by walking through them, which can take long on a big host. So the lists never wait for sizes: they are asked for separately, with a time limit of one minute instead of the usual 10 seconds, and a size that does not arrive is shown as unknown.

The lists are read when a page opens, after every command DockGUI runs (a deploy changes them too), and on the refresh button. They do not follow Docker events: the event stream DockGUI already reads is filtered to containers, services and nodes, and widening it would rebuild the stack list on every pulled image. What changes outside DockGUI shows on the next refresh.

### What can be removed

Every removal is one docker CLI command, shown in the activity drawer with the user's name. None uses force.

| Button | Command | Offered when |
| --- | --- | --- |
| Remove an image | `docker image rm <every tag>`, or the image ID if it has no tag | no container uses it |
| Remove a volume | `docker volume rm <name>` | no container uses it |
| Remove a network | `docker network rm <name>` | no container and no service uses it, and it is not one of Docker's own |
| Remove dangling images | `docker image prune -f` | always |
| Remove all unused images | `docker image prune -a -f` | always |
| Clear the build cache | `docker builder prune -f` | there is a build cache |
| Remove unused anonymous volumes | `docker volume prune -f` | always |
| Remove unused networks | `docker network prune -f` | always |

A cleanup can only be confirmed when the dialog has something to list.

Deliberately not built: removing something that is in use, removing unused named volumes in bulk (`docker volume prune --all`), `docker system prune`, and pruning containers.

An image is removed by its tags because Docker refuses to remove an image by ID, without force, when its tags are in more than one repository. A network is removed by name, or by ID if its name could be read as an option or is not unique: Docker accepts network names such as `-x`.

### Safety

- Every removal asks first. The dialog shows the exact command, which comes from the server, and what it will remove.
- For a cleanup the dialog lists the items, their number and their size, worked out by the rules below. Docker decides again when the command runs, and the dialog says so.
- Removing a volume destroys data. The dialog names the stack the volume belongs to and asks for the volume's name to be typed, as deleting a stack does. An anonymous volume is the exception: its name is 64 random characters, and the cleanup takes such volumes without any typing, so asking for it one by one would add effort and no safety.
- The dialog for "remove all unused images" says that images of stacks that are down are removed too and are pulled again at their next deploy.
- The server decides again when a removal is asked for: it reads the list afresh and refuses anything that is in use, is Docker's own, or is no longer there. So DockGUI's own image and volumes cannot be removed while it runs: its own container uses them.
- The browser sends an image ID, a volume name or a network ID, never a command. Each is checked against a pattern that starts with a letter or digit, then looked up in Docker's own list. What reaches the CLI is a single argument taken from that list, never passed through a shell, and never one that starts with `-`.

### How Docker decides what a cleanup removes

Checked against Docker 27.5.1 (classic image store) and 29.10.0 (containerd image store) in throwaway daemons.

- **Images:** `docker image prune` removes dangling images that no container uses, running or stopped. With `-a` it removes every image that no container uses.
- **Dangling** is not the same in the two image stores. For an unused image that was pulled by digest, the classic store says dangling and `docker image prune` removes it; the containerd store says not dangling and keeps it. So DockGUI asks Docker which images are dangling (the `dangling` filter of the image list) instead of looking for missing tags.
- **Spare tags:** `docker image prune -a` also takes tags away from images that stay. If an image in use has several tags, the classic store keeps one of them and the containerd store keeps the ones containers were created from. Nothing is deleted by that, but a stack that names a removed tag pulls or builds it again. The dialog says how many images this applies to.
- **Kept after all:** the containerd store keeps an unused image whose name a container was created from, which happens after a tag has moved to a newer image. The dialog lists such an image, and Docker leaves it.
- **Build cache:** `docker builder prune` removes the entries that no build is using and that are not also layers of an image. There is nothing to list, only a size. The figure DockGUI shows as freeable matched what the command freed on both versions.
- **Volumes:** `docker volume prune` removes volumes that carry the label `com.docker.volume.anonymous` and that no container uses, running or stopped.
- **Networks:** Docker counts only running containers. `docker network prune` removes a network that stopped containers still refer to, and they then fail to start until their stack is deployed again. DockGUI is stricter for a single removal, which it does not offer while any container refers to the network. The cleanup is Docker's, so its dialog marks the networks that stopped containers refer to.
- **Swarm networks** are removed only on a manager, and only when no service uses them.
- **`docker_gwbridge`** has no container but is in use for as long as the host is part of a swarm. Once the host has left the swarm, `docker network prune` removes it.

### Queue

These commands belong to no stack. They run one at a time for the host, in a queue of their own, and appear in the activity drawer without a stack. They do not wait for stack commands: a cleanup started in the middle of a deploy can remove a network the deploy has just created, exactly as it can on the command line.

## Login

- **OIDC:** authorization-code flow with PKCE against any provider through its discovery URL. Tested first against Authentik. Access can be limited to one group, read from a configurable claim (default `groups`).
- **Local admin:** one break-glass account, needed because the identity provider may itself run in a stack DockGUI manages. Its password hash is set by env var, or at first login and stored in the data folder; an env hash wins. The hash comes from a built-in `hash-password` command and contains no `$`, so it survives compose files.
- Everyone who gets in is a full admin. There are no roles.
- The login page shows the OIDC button first and the local admin as a small secondary link. An env var hides local login entirely.
- Sessions last 30 days from last use. Logout ends only DockGUI's own session.
- A session is a signed cookie; the server keeps no list of sessions. Logout therefore clears the browser's cookie but cannot revoke a copy of it.
- Local login is rate-limited: five failed attempts a minute, counted for everyone together, because addresses cannot be trusted behind a proxy.
- A password set at first login has at least 8 characters.
- OIDC asks for the scopes `openid profile email`. The group claim is read from the ID token, or from the userinfo response if the token does not carry it.

## Configuration

Every setting is a line in `dockgui.yml` in the data folder; exact names are fixed in the code. The settings are:

- stacks folder
- port (default 5080)
- public URL (needed for OIDC redirects)
- OIDC issuer, client ID, client secret, required group, group claim name
- hide local login
- admin password hash
- update-check interval in hours (default 6; 0 means only on request)
- whether a stopped stack shows its updates (default: it does)
- MQTT broker address, user name and password, and whether Home Assistant may install updates
- webhook addresses before and after a deploy, an update, a stop and a delete, and how long an answer is waited for (default 120 s)

The environment says two things only: where the data folder is (`DOCKGUI_DATA_DIR`), because the file is found through it, and which build this is (`DOCKGUI_VERSION`, written by the image build). Settings were environment variables once. One that is still set stops DockGUI at start, with the variable and the line it becomes in the message: ignoring a password hash or "hide the local login" without a word would open the door.

- A value of `null`, an empty one, or a missing line means the default. A file that names every setting and sets none changes nothing; `dockgui.yml` in the repository is that file.
- A value is taken as the text that was written, not as the number YAML reads into it: a password `0123` stays `0123`.
- A name the file does not know, a list or a map as a value, and broken YAML each stop DockGUI at start, with the file and the name in the message.
- The data folder cannot be set in the file.
- DockGUI follows the file while it runs. It looks at it every two seconds (polling, like the stack folders, because change events do not arrive on network and VM mounts) and goes on with what it says: sign-in, the update interval, MQTT. The stacks folder and the port are fixed at start. A file it cannot use changes nothing; the settings in use stay, and the settings page shows the reason.
- The settings page (`settings.get`, `settings.save`) reads and writes this file and nothing else. Saving changes only the values in the text, so comments and layout stay; the result is checked with the rules of the start, and nothing is written if DockGUI could not run with it. The file is replaced in one step. After writing, the server reads the file again at once and does not wait for the next look.
- Secrets (client secret, MQTT password, admin password hash) are never sent to the browser, only whether they are set. The page takes the admin password as a password; the server stores its hash.
- At start, DockGUI writes that empty file into the data folder if none is there, so there is one to edit. It never changes a file that is there. If it cannot write the file, it says so and starts anyway.

The data folder holds only what must survive restarts: the admin hash if set at first login, the session secret, and the update-check cache. The settings file is the one thing in it that a person writes.

The UI is English only.

## Update checks

- Compares the digest of each locally pulled image with the registry's digest for the same tag, reusing the host's Docker registry logins.
- Runs every 6 hours (configurable), plus a "check now" button.
- Skips images pinned by digest and images built locally. A service opts out with the label `dockgui.update-check=false`.
- A badge appears on the stack and the service; its button pulls and redeploys.
- DockGUI installs an update by itself only for a stack that asks for it: `auto_update: true` in its `.dockgui.yaml`, set with the Auto-update switch next to the stack's Update button, or from Home Assistant. Every check, scheduled or "check now", then queues the Update action for such a stack if it runs and a service has a newer image. A stopped stack is left alone, because updating would start it. The activity list names `auto-update` as who ran the commands.
- Not built: giving up. An update that leaves the newer image waiting (the pull fails) is tried again at every check.
- A stopped stack shows its updates like any other, unless that is switched off (`update_hide_stopped`). Then its services with a newer image have the state `hidden` in place of `available`: no badge on the stack or the service, and the stack reads "Stopped". Its tags are still asked about, so the update shows the moment the stack runs. Only a Compose stack can be stopped; one that runs in part shows its updates.
- The state is set where the stack list is built, so every reader of the list agrees: the pages and Home Assistant.
- Not built: a wait before hiding. A stack that is stopped for a moment only (a restart, a reboot of the host) hides its update and shows it again, which Home Assistant takes for a new update.

### What is compared

For every service that runs something, the digest of the image in use is compared with the digest its tag points to in the registry right now.

- **The registry side** is one `HEAD` request on the tag's manifest. Docker Hub does not count `HEAD` against its pull limit.
- **The local side** is what Docker recorded when the image was pulled. That is the digest the tag resolved to, which for a multi-platform image is the index, not the manifest of one platform. A `HEAD` on the tag returns the same kind of digest, so the two compare directly.
- Where Docker keeps that digest depends on the image store, so DockGUI reads both places:
  - classic store (the default up to Docker 28, checked on 27.5.1): in the image's `RepoDigests`, by repository. One image can carry several, and gets another when it is pulled by a platform's digest.
  - containerd store (the default for new installs of Docker 29, checked on 29.4.0 and 29.9.3): the image ID itself is that digest. Once the tag has moved on, Docker forgets the old image entirely, so the container's image ID is all there is.
- **Like with like:** if the registry's digest is an index and no local digest equals it, the index is fetched once and remembered. An image that is known only by one platform's manifest is still current if the index lists that manifest.
- **Swarm** pins every service to the digest it resolved at deploy time (`image:tag@sha256:…`). That digest is compared, so tasks on other nodes are covered too.
- After an update the badge goes away on its own: the comparison is made again whenever the stack list is rebuilt, against what the registry said last. No new request is needed.

### What is skipped

- A reference with a digest in it (`image@sha256:…`, with or without a tag).
- An image built on the host. The classic store has no digest for such an image. The containerd store has one even for an image that was never pushed, so there DockGUI goes by the compose file's `build:` key and by the labels Compose puts on what it builds. A locally built image of a stack DockGUI has no compose file for can therefore show up as "check failed"; the opt-out label silences it.
- A service labelled `dockgui.update-check=false`, on its containers (`labels:`) or, in swarm, on the service (`deploy.labels:`).
- A service that runs nothing.

### How it runs

- The schedule runs in the server, whether or not a browser is open. The first check after a start waits 30 seconds, or until the interval since the last check has passed, so restarts in a row do not each ask every registry.
- "Check now" starts a check and returns at once. The stack stream says that a check is running and brings the result.
- Every registry request has a 10-second limit, and four run at a time.
- An image that cannot be checked is recorded as failed with the reason, and is never shown as an update. The others are checked all the same.
- What the registries said is kept in `update-checks.json` in the data folder, by tag, with the time of the check. Nothing else is in that file.
- All stacks on the host are checked, also those DockGUI does not manage.
- Registry requests are reads over HTTP and are not listed in the activity drawer. Pulling stays the docker CLI's job.

### Logins

- DockGUI reads the plain `auths` entries of Docker's own config: `$DOCKER_CONFIG/config.json`, or `~/.docker/config.json`. In its container that is `/root/.docker/config.json`, which has to be mounted from the host, read-only.
- Logins kept in a credential store (`credsStore`, `credHelpers`) cannot be read from inside the container and are not used.
- A login is sent only to the registry it belongs to and to the token server that registry names, and only over TLS unless the registry itself is a plain-HTTP one on the local network. It is never written to a log, an error message, the cache or the activity list.
- A registry is reached the way the daemon reaches it: over TLS, or over plain HTTP if it is on `localhost` or in the daemon's list of insecure registries. A registry named `localhost` in an image reference is the Docker host's, which DockGUI's container cannot reach; such images show as "check failed".

### In the UI

- A stack with an update shows an "Update" pill in the list and "Update available" in its header; each affected service shows "Update available". The button is the stack's existing Update.
- On DockGUI's own stack that button is the self-update (see "External stacks").
- External stacks are checked and get the badge, but no button: DockGUI has no compose file to pull and deploy from. The badge says so.
- Below the list: when the registries were last asked, "Check now", and how many checks failed, with the reasons.
- A failed check shows as "Check failed" on the service, with the reason.

### Home Assistant

- MQTT auto-discovery, with no YAML needed on the Home Assistant side.
- One device per stack, with one `update` entity for the whole stack. An entity per service was built first and dropped: it cluttered Home Assistant, and a stack that needs two update entities is better split into two stacks. Topics live under `dockgui/`.
- The "Install" button in Home Assistant triggers pull-and-redeploy only when enabled by env var. It is off by default, because anyone who can publish to the broker could otherwise trigger deploys.

How it is built:

- MQTT is off unless a broker address is configured.
- Topics are `dockgui/<host>/…`, and devices are `dockgui_<host>_<stack>`, where `<host>` is the name of the machine Docker runs on. Two DockGUIs can share a broker, and the IDs survive a new DockGUI container. They change if the Docker host is renamed.
- The entity speaks for the tracked services of its stack: not for pinned, locally built or opted-out services, nor for a service that runs nothing. A stack without a tracked service has no entity and no device. External stacks are included.
- A service whose update is hidden because its stack is stopped is still tracked, so the entity stays, and with it what was set up for it in Home Assistant. It shows no update: latest is set to the installed version. Removing the entity was considered and dropped, because Home Assistant forgets an entity's name and area when it loses the entity.
- The versions Home Assistant shows are the tag and the first twelve hex digits of the digest, for example `2.13@1a2b3c4d5e6f`, one per tracked service, joined with commas. Home Assistant offers an update whenever installed and latest differ, so for a service whose check failed, or has not run yet, latest is set to the installed version. `release_summary` names the services that have a newer image, cut to the 255 characters Home Assistant takes, and is sent empty when there is none, because Home Assistant keeps the last one otherwise.
- Availability is one topic per DockGUI, `dockgui/<host>/availability`, with a last will of `offline`.
- When Home Assistant announces `online` on `homeassistant/status`, everything is sent again.
- Messages are retained. When a stack disappears, or loses its last tracked service, its discovery and state messages are cleared, which removes the device from Home Assistant. Leftovers of an earlier run are cleared on connect, but never while Docker is not answering, because then the stack list is incomplete.
- Version 0.1.1 announced each stack on `homeassistant/device/<id>/config` with an entity and a state topic per service. Those messages count as leftovers and are cleared on connect, which removes the old entities from Home Assistant.
- Install: only when switched on does the discovery message carry a `command_topic`, and without one Home Assistant offers no Install. DockGUI ignores install commands when the setting is off, whoever publishes them, and ignores retained ones always.
- Auto-update: with installs switched on, a stack DockGUI can update also announces a `switch` on `homeassistant/switch/<id>/config`, for the same device, with the entity category `config`. Its state is `ON` or `OFF` on `dockgui/<host>/<stack>/auto_update`, and Home Assistant sends the wish to `…/auto_update/set`. It is tied to the install setting because switching auto-update on is as good as pressing Install at every check; without that setting the switch is not announced and its commands are ignored, as are retained ones always. The switch writes the stack's `.dockgui.yaml`, like the switch on the stack's page, and a change made there shows in Home Assistant.
- An install updates the whole stack, because that is what the Update button does. While it runs, the entity reports `in_progress`. The command shows in the activity drawer as triggered by "Home Assistant".
- Install is offered only for stacks DockGUI can update: not for external stacks.

## Webhooks

Other tools get a turn before and after DockGUI changes a stack: a flow that takes snapshots before an update, say. There is a "pre" and a "post" address for each of deploy, update, stop and delete, all of them settings; start and restart change neither images nor data and have none.

- The call is part of the stack's queued job, so it is in order with the commands and nothing else touches the stack while it waits. DockGUI sends a `POST` with JSON and waits for the answer, up to the timeout from the settings.
- The "pre" hook decides. Only a 2xx answer lets the commands run; otherwise the job ends there. The "post" hook is told how the commands ended (`ok`, `exit_code`) and is also called when they failed. It is not called when the "pre" hook stopped the job, and not after DockGUI's own update, which DockGUI does not live to see the end of.
- An update calls the update hooks only. Auto-update and Home Assistant go through the same job, so their updates wait for the hook like any other; `by` in the body says who asked.
- The body names the stack as it was when the action was asked for: name, folder, mode, status, services with their images, and what its containers on this host mount (Docker volumes by name, bind mounts by host path). Nothing from `.env` is in it.
- Each call is listed with the commands, as the `curl` that does the same and with the answer as its output, because principle 3 holds for it too: what DockGUI does is visible. The exit codes are curl's (22: not a 2xx, 28: no answer in time, 7: no connection). DockGUI makes the request itself; the image has no curl.
- The hooks are read when the job's turn comes, so a change to the settings applies to jobs that are still waiting.

## Milestones

1. **Compose core:** stack list, editor, actions, log viewer, exec terminal, external stacks, activity drawer, OIDC and local login, and the visual identity.
2. **Swarm:** detection, per-stack mode with marker and guessing, the swarm action mapping, replica counts.
3. **Updates:** digest checks, badges, MQTT and Home Assistant.
4. **Images, volumes and networks:** the three pages, single removals and the cleanups.

The work list and everything wanted later are in [ROADMAP.md](../ROADMAP.md).

## Look

The layout is Dockge's: stack list on the left; editor, logs and actions on the right. It follows the system's light or dark setting. Status, restart and logs must be usable on a phone; the editor is desktop-first.

The approved visual reference is [mockups/index.html](mockups/index.html) (2026-11-13). Build the UI to match it:

- **Surface:** translucent white cards with large rounded corners on a pale blue gradient. The dark theme uses the same cards on a near-black navy gradient with a faint blue glow.
- **Colour:** the primary is Docker's "Moby Blue", `#1D63ED`. Light-theme text is Docker's "Dark Blue", `#00084D`. The older whale blue `#2496ED` is not used.
- **Type:** DM Sans for the interface; DM Mono for code, paths and logs.
- **Stack list:** the selected stack is a solid blue pill; small badges show the service count, "Stopped" or "Update".
- **Services:** one card per service, not a table.
- **Status:** pastel pills (green for running, amber for update available, grey for stopped).

Themed or metaphor-driven identities were tried and rejected; do not reintroduce them.

What the mockup does not show follows the same language: dialogs and the activity drawer are the mockup's card made denser over a dimmed page, and the exec terminal is dark in both themes. On a phone the logs come before the editor.

## Versions and releases

- The `VERSION` file at the repository root holds `major.minor`. A person changes it; nothing writes to it.
- The patch number comes from the release tags: `.github/next-version.sh` asks the remote for the tags `v<major>.<minor>.*` and goes one above the highest, or starts at 0. So it goes up by one with every build, and starts over when `VERSION` changes.
- Every push to `main` is a build, and every build is a release. The pipeline builds the image with the version as a build argument, pushes it as `<version>`, `latest` and `sha-<commit>`, and then creates the GitHub release `v<version>`, which also creates the tag. The release comes last, so a build that fails does not use up a number.
- Builds run one at a time, so two pushes in a row are never given the same version. If a third push arrives while one build runs and one waits, GitHub drops the waiting one; its commits are part of the next release.
- The image carries its version in `DOCKGUI_VERSION`. The UI shows it next to the name in the sidebar, to signed-in users only. Without it (a build by hand, `pnpm dev`) the version is `dev`.

## Development and tests

- Development and tests run only against local Docker Desktop, never against remote hosts. Swarm is tested by turning Docker Desktop into a one-node swarm.
- Vitest. Unit tests cover the pure logic: mode guessing, `.env` parsing, command building, update comparison.
- A small set of integration tests deploys a tiny real stack.
- No browser end-to-end tests.
- The dev server and the tests set `DOCKER_CONTEXT=desktop-linux` themselves, and the tests fail before touching anything if that context is not Docker Desktop.
- Stacks for development and tests live in `.dev/` inside the repository (ignored by git), never in `/opt/stacks`.
- OIDC is developed and tested against a mock provider in a container (`dev/compose.yaml`). Its login page takes any username; `alice` is in the `admins` group. Authentik itself has not been tested yet.
- The workspace stays on TypeScript 6 until `vue-tsc` runs on TypeScript 7.
- The swarm integration suite turns Docker Desktop into a one-node swarm if it is not one, and leaves the swarm again afterwards. If it already was a swarm, it is left as it was.
- Tests run with a Docker config of their own (`.dev/docker-config`): the developer's contexts and CLI plugins, but no credential store. They pull only public images, and so neither depend on registry logins nor hand them to a swarm through `--with-registry-auth`.
- Update checks are tested against a registry in a container (`dev/compose.yaml`, `localhost:5980`, no login). The tests build tiny images, push them there, and move a tag inside the registry the way a publisher would, so the local copy stays as it was. The registry client's login paths (Basic, Bearer token, refusal, rate limit, time limit) are unit-tested against a stand-in server in the test process.
- A check covers every image in use on the machine, so a test run also sends anonymous `HEAD` requests to the public registries of whatever else is running there. It uses no logins and pulls nothing.
- MQTT is tested against a broker in a container (`dev/compose.yaml`, `localhost:1884`, no login): the exact messages, the clean-up of leftovers including those of version 0.1.1, the resend on Home Assistant's birth message, and the install command with the setting off and on.
- The pages for images, volumes and networks are tested on Docker Desktop only by reading, and by removing an image, volumes and networks that the test created itself under names of its own. **No test, script or manual check runs a cleanup (`prune`) command on Docker Desktop**, which holds other projects' images and volumes. The commands and the rules behind the dialogs are unit-tested.
- The cleanups are proven for real by `pnpm prune-check` (`server/test/prune-check`), which is not part of `pnpm test`. It starts a Docker daemon of its own in a container on Docker Desktop (`docker:27-dind`, then `docker:29-dind`), builds a scene in it (images, volumes and networks that are unused, in use, dangling, anonymous, held by a stopped container or by a swarm service), runs every cleanup through DockGUI's engine, compares what Docker removed with what the dialog would have listed, and removes the container again. The engine reaches that daemon, for its reads and for the CLI, through a unix socket that forwards to `docker system dial-stdio` inside the container, so the engine itself needed no change. The Docker config it runs with knows no context at all: if the socket setting were ever lost, the CLI would stop instead of reaching the machine's own Docker. `pnpm prune-check 29-dind --serve` serves DockGUI on such a daemon instead, for clicking through the dialogs.
- Home Assistant itself is not part of `pnpm test`. `pnpm ha-check` (`server/test/ha-check`) starts a fresh Home Assistant and a broker in containers, sets that Home Assistant up, runs DockGUI's engine and MQTT code against it, reads the result back through Home Assistant's API and removes the containers again. It pulls the Home Assistant image, about 2 GB, and takes a few minutes. Run it after a change to the MQTT messages, and when a Home Assistant release changes MQTT discovery.

## To verify while building

These were assumed during design. They were checked on 2026-11-13 against the current documentation and the Docker CLI 29.4.0.

### tRPC typed streaming

Confirmed for tRPC 11.28 ([subscriptions](https://trpc.io/docs/server/subscriptions), [httpSubscriptionLink](https://trpc.io/docs/client/links/httpSubscriptionLink)).

- A subscription is an async generator on the server. Observable subscriptions are deprecated and go away in v12.
- The client receives it over server-sent events with `splitLink` routing subscriptions to `httpSubscriptionLink` and everything else to `httpBatchLink`.
- `opts.signal` aborts when the browser disconnects; cleanup goes in `try … finally`.
- Same-origin cookies are sent with the event stream, so the session cookie works unchanged.
- Keep-alive is `initTRPC.create({ sse: { ping: { enabled, intervalMs } } })`, off by default.
- The docs do not mark this as experimental. They do not mention the standalone Node adapter in connection with streams; DockGUI uses that adapter and its integration test covers a stream over it.
- Not in the docs but relevant: browsers allow six HTTP/1.1 connections per origin, and each open stream holds one. DockGUI keeps to three streams per tab (stacks, activity, logs). A reverse proxy that speaks HTTP/2 removes the limit.

### `docker stack deploy` without a `version:` key

Accepted. Settled on 2026-11-13 with real deploys to a one-node swarm on Docker Desktop (engine 29.4.0).

- `docker stack deploy -c compose.yaml --with-registry-auth --prune <name>` on a file with no `version:` key exits 0 and creates the services, both with the host's CLI 29.4.0 and with the CLI inside the DockGUI image, 29.9.3.
- The swarm integration suite deploys such a file on every run.
- The documentation still does not say so, which is why the image stays pinned to major version 29.
- `docker stack deploy` prints that `--detach=false` will become the default in a future release. DockGUI passes `--detach=true` so that its behaviour does not change with it.

### Validating for swarm without deploying

`docker stack config -c compose.yaml` ([reference](https://docs.docker.com/reference/cli/docker/stack/config/)).

- It runs entirely in the CLI: it worked with no reachable daemon, so it needs neither a swarm manager nor a connection.
- `-c -` reads the file from stdin. `--skip-interpolation` leaves variables unresolved.
- It checks the schema only. It accepted `container_name`, `depends_on` and `restart` without a word, and turned an unset variable into an empty value. The warning about keys that do not fit swarm therefore has to come from DockGUI's own key lists (see "Resolving a stack's mode").
- Like `stack deploy`, it does not read `.env`; the values have to be in the command's environment.

### Home Assistant MQTT discovery for `update` entities

Settled on 2026-11-16 against a real Home Assistant 2026.11.1, and again on 2026-11-17 against 2026.11.2 after the change to one entity per stack, in a container on Docker Desktop, on a Mosquitto 2 broker, with DockGUI's engine and MQTT code publishing a real stack from the test registry. `pnpm ha-check` repeats the check (see "Development and tests"). The format is from the [MQTT update](https://www.home-assistant.io/integrations/update.mqtt/) and [MQTT discovery](https://www.home-assistant.io/integrations/mqtt/) pages.

- One discovery message per stack on `homeassistant/update/<id>/config`: the entity's own settings (`unique_id`, `state_topic`, and `name: null`, which names the entity like its device), with `dev` (needs `ids`) and `o` (origin). Version 0.1.1 used `homeassistant/device/<id>/config` with one component per service under `cmps`.
- State is JSON on the entity's `state_topic`: `installed_version` (required), and optionally `latest_version`, `title`, `release_summary`, `release_url`, `entity_picture`, `in_progress`, `update_percentage`. DockGUI sends the first two, `release_summary` and `in_progress`.
- **What makes the Install button appear: the `command_topic`.** Without it the entity has `supported_features` 4 (progress only), Home Assistant shows no Install button, and calling `update.install` on it is refused. With it the value is 5 (install and progress), and pressing Install publishes `payload_install` to that topic. `payload_install` has no default, so it is set.
- Sending the discovery message again with or without `command_topic` changes the existing entity in place. That is how the setting takes effect after a restart of DockGUI.
- To remove an entity, publish an empty retained payload to its discovery topic. Its device goes with it once it has no entity left.
- Home Assistant announces itself with `online` on `homeassistant/status` when it starts; DockGUI sends everything again when that arrives.
- Availability: `availability_topic` with `online` and `offline`.

What was seen in Home Assistant:

- The stack as a device with DockGUI as manufacturer, "Compose stack" as model and a link back to the stack's page.
- One `update` entity for the whole stack, named like the stack (`update.<stack>`), although two of its services are checked. The service with the opt-out label is not in its version.
- The entity going from `off` to `on` when a newer image was pushed and checked, with the two versions as DockGUI sent them, and the services it is for in `release_summary`.
- An upgrade from version 0.1.1: Home Assistant had the stack as a device with an entity per service; after DockGUI connected, those entities were gone and the device had the one new entity.
- With installs off: no Install, `update.install` refused, and an `install` published straight to the command topic ignored by DockGUI.
- With installs on: Install runs `compose pull` and `compose up -d` through the normal command runner as "Home Assistant", the entity shows the update in progress while it runs, and afterwards installed and latest agree again and `release_summary` is empty.
- A stack DockGUI does not manage has an entity but no Install, also with installs on.
- After a restart of Home Assistant the entity is back with its state.
- Deleting the stack removes its device and its entity.

A broker that wants a user name and password was checked by hand with a Mosquitto container: the right login connects and announces the devices, a wrong one is refused and reported without the password, and the password is in no message.

Not checked: a broker that needs TLS, and Home Assistant's own UI in a browser. The entity's features and state were read through Home Assistant's API, which is what its UI draws from.
