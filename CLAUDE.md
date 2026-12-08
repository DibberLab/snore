# Snore Log

- What: phone web app that listens overnight for snoring and gives a morning report with audio clips. Everything runs and is stored in the browser (IndexedDB). No backend.
- Repo: `DibberLab/snore`. Site name in dibberlab-infra: `snore`. Hostname: `snore.dibberlab.me`.
- Type: static, served from `site/`. No build step.
- Deploy: `.github/workflows/deploy.yml` is dibberlab-infra's `templates/deploy.yml`, unchanged. Merging to `main` deploys. Work on branches and open PRs.

## Unusual things

- The microphone needs HTTPS (getUserMedia). Cloudflare + the wildcard origin cert cover that. Don't add a `Permissions-Policy` that blocks `microphone`.
- The nginx static template is fine as is. The site needs no custom config.
- `site/detector.js` must keep working in Node: run `npm test` after any change to it.
- Stored data shape (IndexedDB `snorelog` v1, stores `nights` and `clips`) is on users' phones. Keep it loadable when changing the code, or add a migration in `onupgradeneeded`.
