# Hosting the sandbox

What gets hosted is the **BASIS sandbox**: the simulation UI and its API. It uses synthetic prices, no wallet, no
keys and **no database**; state lives in the server's memory (a session expires after an hour and a restart clears
them all). It is not the BASIS trading agent, which is not built yet.

## Option A: one Render service (default)

`render.yaml` describes a single free web service that serves both the UI and the API.

1. Push the repository to GitHub (Render builds from a Git repository).
2. In Render choose **New, Blueprint** and select the repository, or create a web service by hand with the same
   settings as `render.yaml` (build command, start command, health check `/api/health`).
3. When the first deploy is live, check `https://<service>.onrender.com/api/health`: it must answer
   `"dataMode":"SIMULATION"` and `"liveFundsEnabled":false`.

Environment, all set by the blueprint or by Render itself:

| Variable | Value | Why |
|---|---|---|
| `NODE_VERSION` | `22.23.4` | the version this was tested on (the repo's pinned 24.22.1 is not required) |
| `HOST` | `0.0.0.0` | the server binds to 127.0.0.1 by default, which Render cannot reach |
| `PORT` | set by Render | the server reads it |
| `RENDER_EXTERNAL_URL` | set by Render | the server uses it as the one origin allowed to make changes |
| `APP_BASE_URL` | optional | only when another site fronts the service (Option B) |

## Option B: UI on Vercel, API on Render

Keep the Render service from Option A. Deploy the UI to Vercel with the build command `npx vite build`, the output
directory `dist/web`, the install command `npx pnpm@11.25.0 install --frozen-lockfile --ignore-scripts`, and a
`vercel.json` that forwards the API so the browser only ever talks to Vercel (no CORS needed):

```json
{ "rewrites": [{ "source": "/api/:path*", "destination": "https://<service>.onrender.com/api/:path*" }] }
```

Then set `APP_BASE_URL` on the Render service to the Vercel site's origin (for example
`https://basis-sandbox.vercel.app`). The API rejects any change request whose `Origin` is not exactly that value,
so without it every button on the Vercel site answers 403. A visit straight to the Render URL then also answers 403
on changes, which is expected.

## Things to know

- **Free Render services sleep** after about 15 minutes without traffic and take up to a minute to wake. Open the
  site shortly before a demo.
- **Sessions are not persistent.** A restart or redeploy clears every sandbox.
- **No database is needed today.** If the evidence log or the market recorder ever needs to be hosted, Neon or
  Supabase Postgres would be the place; `migrations/` holds only the schema of an earlier prototype's job store, which the
  sandbox does not use.
- **Nothing secret is required.** The optional AI model settings (`S2A_BASE_URL`, `S2A_API_KEY`) are left unset, and
  the AI panel then shows its labelled rule fallback.
