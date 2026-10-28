# Testbed router

`tb router up|reload|down` manages the official `caddy:2` image as the labelled
`testbed-router` container. It uses host networking and a 128 MiB memory limit.
HTTP listens only on `127.0.0.1:8700`; the admin API listens only on
`127.0.0.1:2719` (the host's existing port 2019 is untouched).

Generated JSON lives in `$XDG_STATE_HOME/testbed/router/caddy.json` (default
`~/.local/state/testbed/router/caddy.json`). Routes come from running environment
state. Caddy's reverse proxy handles WebSocket upgrades for Vite/Next HMR.
Unknown hosts return 404. Neither automatic HTTPS nor ports 80/443 are enabled.
The CLI refuses to adopt an existing container without both ownership labels, and
refuses to reload or remove a router whose `dev.testbed.installation` label (or, for
older routers, mounted `<stateRoot>/router` directory) names a different state
directory. Separate installations (any state root other than `~/.local/state/testbed`) must
configure a non-default `routerName`, `routerPort` and `routerAdminPort` in
`config.yaml`; tb refuses to run with the shared router's name or ports there. The
router is started only by `tb up` of an environment with apps and is never removed
by `tb down`; use `tb router down` explicitly.
