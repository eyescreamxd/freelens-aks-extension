# Contributing

Thank you for helping with the AKS connector for Freelens. This file says how to set up the code,
what a change must pass, and how a release is made. Security reports do not go here: see
[SECURITY.md](SECURITY.md).

## Set up

You need Node.js 24 (`.nvmrc`) and pnpm 12, which Corepack provides. With
[mise](https://mise.jdx.dev) installed, `make setup` installs the pinned tools and the dependencies;
without it:

```sh
corepack enable
pnpm install --frozen-lockfile
```

To try a change in Freelens, run `pnpm dev`, which rebuilds on every change. Then install the
extension once from this directory: Extensions (`ctrl`+`shift`+`E` or `cmd`+`shift`+`E`), the path
of the directory, Install. Reload the extension after a rebuild. A change to the entries of
`package.json` needs Freelens restarted. `pnpm pack:dev` builds a tarball to test an install the way
users get it.

Signing in needs a Microsoft Entra ID account that can read AKS clusters. Unit tests need none.

## Know the code first

- [AGENTS.md](AGENTS.md) describes the three bundles (main, renderer, exec helper) and lists the
  rules that fail silently: each one compiles when it is broken and breaks the extension at runtime.
  Check a change against that list.
- [THREAT-MODEL.md](THREAT-MODEL.md) states who can attack the extension, which properties must hold,
  and where each is enforced. A change to a surface it names keeps those invariants, and a change
  that adds or alters one updates the file in the same pull request.
- The design is in `docs/superpowers/specs/2026-11-16-aks-connector-design.md` (in Russian). It
  records the decisions and the reasons for them.

## Make a change

1. Open an issue first for a change of behaviour, so that the approach is agreed before the work.
   A small fix can go straight to a pull request.
2. Branch from `main`.
3. Write the test first. It fails for the reason you expect, then the change makes it pass. Tests sit
   beside the module they test (`foo.ts`, `foo.test.ts`); `test/freelens-extensions.ts` stands in for
   the host's API. A fix of a race comes with a test that forces the order that broke it.
4. Run the checks that CI runs:

   ```sh
   pnpm type:check
   pnpm test
   pnpm biome:check     # pnpm biome:fix applies the formatting
   pnpm knip:check
   ```

   `make verify` runs all of them after a build.
5. Open a pull request against `main`. Say what the change does and why; the diff shows how. CI runs
   the unit tests on macOS, Linux and Windows, the type check, Biome, knip and Trunk, and every check
   must pass before `main` accepts the merge.

## Commits

Use [Conventional Commits](https://www.conventionalcommits.org): `type(scope): subject`, with a type
such as `feat`, `fix`, `docs`, `test`, `ci`, `build` or `chore`, and a scope such as `main`,
`renderer`, `helper`, `broker`, `auth` or `catalog`. Keep the subject under about 50 characters and in
the imperative. When the reason is not obvious from the diff, the body says it.

## Security-sensitive code

Take extra care, and say so in the pull request, when a change touches:

- the helper endpoint and the handshake (`src/main/helper-server.ts`, `src/helper/`);
- how secrets are stored, handed out or removed (`src/main/broker.ts`, `src/main/secret-store.ts`,
  `src/main/credentials.ts`, `src/main/safe-storage-credentials.ts`);
- what is written to disk (`src/main/kubeconfig.ts`);
- sign-out, uninstall, reinstall and deactivation (`src/main/handlers.ts`, `src/main/uninstall.ts`,
  `src/main/handover.ts`, `src/main/index.ts`).

No token, certificate, key or nonce may reach a log line, an error message or a file in clear text.

## Dependency updates

Renovate proposes npm and toolchain updates, and Dependabot proposes updates of the GitHub Actions and
security fixes. Nothing merges on its own: every such pull request needs a maintainer's approval, and
an update waits 3 days (actions: 7) after its release before it is proposed, except a security fix.
This extension holds cluster credentials, so read each one before you approve it:

1. **The source is the real one.** For an action, the new SHA is the commit of the tag it names:
   `gh api repos/<owner>/<action>/git/ref/tags/<tag>`. For an npm package, the `integrity` in
   `pnpm-lock.yaml` equals `npm view <package>@<version> dist.integrity`.
2. **What changed.** Read the release notes for breaking changes. A change of a runtime dependency
   (`dependencies`: it is bundled into `dist/`) gets a closer look than a development tool.
3. **The checks ran the code.** A workflow that a path filter skipped proves nothing about it: the
   `mise-action` pin, for example, is run only by `mise-lock-check.yaml`.
4. **A version that is days old, not hours.** A release published minutes ago, a new maintainer, or a
   package that lost its provenance is a reason to wait.

## Releases

The maintainers release. A release is a commit on `main` that sets the version in `package.json`, and
an annotated tag `vX.Y.Z` on it with the same version. Pushing the tag runs the Release workflow: it
builds, tests and packs the extension, and publishes the tarball with its SHA-256 as a GitHub
Release. A tag that does not match `package.json` fails the workflow. A version with a hyphen
(`0.2.0-rc.1`) is published as a pre-release.

## License

By contributing, you agree that your contribution is licensed under the MIT License of this
repository.
