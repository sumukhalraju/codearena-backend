# CodeArena backend

This repository is the API, the match authority, and the judge worker. It is nested in the parent repository `codearena` as the `backend` submodule.

The parent repository decides what is true. This repository makes PostgreSQL, Redis, and a single-use container agree with that. Do not “simplify” a rule in a handler. Change `codearena` first.

Start with the parent files:

- `docs/00-start-here.md`
- `docs/02-decisions.md`
- `docs/03-architecture.md`
- `docs/04-match-engine.md`
- `docs/05-judge-and-sandbox.md`
- `docs/10-backend.md` (the build manual)
- `docs/06-http-api.md` and `contracts/openapi.yaml`
- `docs/07-realtime.md`
- `contracts/schema.sql`
- `contracts/constants.json`

## Two processes

| Process | Listens | Does |
| --- | --- | --- |
| `api` | `:4000` | HTTP and WebSocket. No Docker socket. |
| `worker` | `:4001` on the internal network only | Matcher tick, timers, judge, reconciler |

Migrations are a one-shot command, not something the API runs on boot.

## Layout

This repo is one NestJS package so a free Render web service can build it with one command. Domain rules live in `src/domain`. HTTP and the worker share `src/arena.service.ts`. `EMBED_WORKER=true` (the default) starts the matcher and the judge inside the API process. Set it to `false` and run `pnpm start:worker` when you have a second machine.

`SANDBOX_DRIVER=piston` sends source to the public Piston API. `SANDBOX_DRIVER=docker` uses the container flags from the parent judge doc and needs the local language images.

The worked scoring example is `src/domain/rules.test.ts`. If that test and the parent doc disagree, `contracts/constants.json` and the doc win.

## Commands

```powershell
Copy-Item .env.example .env
pnpm install
pnpm db:migrate
pnpm dev
```

`pnpm dev` listens on port 4000 and, with `EMBED_WORKER=true`, also runs the worker. Local PostgreSQL and Redis come from the parent file `deploy/docker-compose.data.yml`.

```powershell
pnpm test
pnpm typecheck
pnpm build
```

Free hosting steps are in the parent file `docs/18-free-deploy.md`. `render.yaml` is the Render blueprint.

## Hard rules

- `users.rating` is assigned in one function, inside the finalize transaction, and nowhere else.
- Player responses go through one projection function. Do not return a Prisma row from a controller.
- The BullMQ payload for a judge job is `{ submissionId }` only. Hidden tests are loaded from PostgreSQL.
- Every container uses the flag list in `docs/05-judge-and-sandbox.md`. One submission phase, one new container, then delete it.
- `internal_error` does not consume an attempt.
- Sample runs do not call the scoring function.
- Vendor `contracts/` from the parent when the app is scaffolded. `scripts/check-contracts.ps1` in the parent fails on drift.

## Deployment status

The API, lobby and match flows, worker, and Piston execution path are implemented. `SANDBOX_DRIVER=docker` is also supported by the judge service, but this repository does not yet include an application Dockerfile or the four production language images. The parent `docs/18-free-deploy.md` documents the managed-service demo path and its Piston tradeoff; `docs/12-infrastructure.md` documents the intended VPS layout. Do not treat the root Compose file as a production deployment recipe until application Dockerfiles, language images, and a production Compose stack are added.
