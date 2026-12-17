# DockGUI roadmap

The design behind this list is in [docs/design.md](docs/design.md).

## Milestone 1: Compose core

- [x] Visual identity: approved, see [docs/mockups/index.html](docs/mockups/index.html)
- [x] Workspace: `server` and `web` packages, tRPC wiring, one container image
- [x] Stack discovery from the stacks folder, with live status from Docker events
- [x] External stacks as read-only entries
- [x] Editor for the compose file and `.env`: Save, Deploy, validation, changed-on-disk banner
- [x] Actions: deploy, stop, restart, update, delete
- [x] Command runner: one at a time per stack, shared live output
- [x] Activity drawer
- [x] Log viewer
- [x] Exec terminal
- [x] Local admin login with `hash-password` and rate limiting
- [x] OIDC login with optional required group
- [x] Relative-bind-mount warning when the stacks folder path differs

## Milestone 2: Swarm

- [x] Detect whether the host is a swarm manager
- [x] Per-stack compose/swarm toggle and the `.dockgui.yaml` marker
- [x] Mode guessing, with the guess labelled
- [x] Warning when toggling to a mode the file does not fit
- [x] Swarm action mapping, with `.env` exported for deploys
- [x] Replica count per service
- [x] Services → tasks → node view
- [x] Exec only for containers on the local node

## Milestone 3: Updates

- [x] Digest comparison on a schedule, plus "check now"
- [x] Skip rules and the `dockgui.update-check=false` label
- [x] Badges with a pull-and-redeploy button
- [x] MQTT with Home Assistant auto-discovery: one device per stack, with one `update` entity for the whole stack
- [x] Optional "Install" from Home Assistant, off by default
- [x] Auto-update per stack: a check that finds a newer image is followed by an update
- [x] Auto-update as a switch in Home Assistant, where installs are allowed

## Milestone 4: Images, volumes and networks

- [x] Pages for images, volumes and networks: what is there, how big, and who uses it
- [x] Remove a single image, volume or network that nothing uses
- [x] Cleanup buttons: dangling images, all unused images, the build cache, unused anonymous volumes, unused networks
- [x] A confirmation for every removal that shows the command and what it will take
- [x] The cleanups proven against a throwaway Docker daemon (`pnpm prune-check`)

## Milestone 5: Settings

- [x] Every setting in `dockgui.yml` in the data folder; no setting is an environment variable any more
- [x] DockGUI follows the file: a change applies without a restart, except the stacks folder and the port
- [x] A settings page that edits the file, keeps its comments and never shows a secret
- [x] Webhooks before and after a deploy, an update, a stop and a delete; the action waits for the one before it

## Wanted later

Not scheduled. Each is separable from the milestones above.

- Agents, to manage several hosts from one instance
- Generic webhook notifications
- File browser for other files in a stack folder
- CPU and memory stats
- Home Assistant stack status sensors and restart buttons
- Whole-history log search
- Roles and a persistent audit log
- Stack rename
- `docker run` → compose converter
- Form-based service editor
- Hosting, licence and CI
