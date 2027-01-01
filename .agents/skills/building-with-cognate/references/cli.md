# Cognate CLI

This file is the only place in the skill that says how the Cognate CLI is installed and invoked.
Everything else says `cognate <command>`. Source: `packages/cli/src/bin.ts` and `index.ts`.

## Install

The CLI is the npm package
[`@godspeedai/cognate-cli`](https://www.npmjs.com/package/@godspeedai/cognate-cli); it needs Bun.
`cognate` means `bunx @godspeedai/cognate-cli`, or the binary after
`bun add -g @godspeedai/cognate-cli`. Pin a version in scripts
(`bunx @godspeedai/cognate-cli@<version>`) so generated apps stay reproducible.

## Commands

```bash
cognate create <dir> --profile copilot|harness [--source <checkout>] [--with a,b]
cognate dev [--port N]
```

Running `cognate` with no command prints the usage string.

`create`:

- `--profile` is required.
- Without `--source`, `@godspeedai/cognate-*` dependencies come from npm, pinned to the CLI's own
  version. With `--source`, packages are packed from that checkout into `.cognate/vendor/` and
  pinned with `file:` dependencies (for unreleased changes).
- `--with` currently wires up nothing: every name is reported as `unsupported`.

`dev` runs in the app directory (default port 3000, bound to 127.0.0.1):

- reads `cognate.config.ts` (`profile`, `instructions?`,
  `semanticWorld?: { entry, name, registryContentHash? }`);
- reads `domain/**/*.sea`. With more than one file you must set `semanticWorld`
  (`entry` is a path such as `domain/organization.sea`). Only `entry` and what it imports, directly
  or indirectly, is in the world; any other file is left out without an error;
- keeps state in `.cognate/app.sqlite`;
- serves `GET /health`, Connect at `/cognate.v1.RuntimeService/*`, and for `copilot` also
  `POST /agui` and a chat UI at `/` (`harness` serves health JSON there);
- uses a scripted local model provider and a development-only authenticator. Neither is for
  production.

Both profiles are agent loops. For an application with no agent or model, skip the CLI and call
`createRuntime` yourself (`cognate-api.md` §2).

Put the validated interaction model in `domain/` (or import it from there) rather than keeping a
second, diverging copy.
