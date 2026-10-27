# Hello Testbed

Zero runtime dependencies; Node 22+. The local `.npmrc` enables `install-links=true`, so npm installs the preset as a package copy and uses this project’s pinned Playwright peer instead of a second copy from the preset’s development installation. `npm ci` installs test tools, then `npx playwright install chromium`. Start with `PORT=21080 node server.mjs` (use a free port in 21000–21999), or `tb up`. Stop the manual server with Ctrl-C.

```sh
npm test
TB_BASE_URL=http://127.0.0.1:21080 \
TB_RESULTS_DIR=/tmp/hello-reports/runs/hello-app/20261027-120000-abcd/e2e \
TB_ALLURE_RESULTS_DIR=/tmp/hello-reports/runs/hello-app/20261027-120000-abcd/e2e/allure-results \
npm run test:e2e
```

The example has functional, accessibility, and visual tests. The Linux Chromium baseline is versioned in `e2e/hello.visual.spec.mjs-snapshots/`; review screenshot changes before updating with `npx playwright test --project=visual --update-snapshots`. Fonts/rendering may differ across platforms; use the same Playwright/browser version and platform for visual comparisons.

`testbed.yaml` provisions Mailpit for consumer tests to use through the preset's `mailpit` fixture. The app itself doesn't send email. Unit tests bind only within 21850–21999 and close their server automatically. Manual smoke verification with suite results and reports: `node verify.mjs` from this directory (installs must already be complete). It allocates an available port in 21000–21999, stops its server in a finally block, and prints the generated report paths.
