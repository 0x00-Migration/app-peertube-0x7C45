# patches/

Changes to the original project in `upstream/`. The submodule stays pinned to the release commit; these patches are
applied to its working tree at build time (`scripts/patches.sh apply`). The original source is never edited in place.

Rules:

- One patch, one change. Every patch is listed in the README's 「改了什么」 section with what it changes and why.
- File names are `NNNN-short-topic.patch` (`0002-shipped-locales-fallback.patch`): the number is the order they are
  applied in (`scripts/patches.sh` sorts by name). Numbers need not be contiguous: `0010-no-ytdlp-update-without-imports`
  follows `0004`. A new patch takes the next free number.
- Patches are made with `git format-patch`, so each carries its own message explaining the change.

Making or updating a patch:

```sh
scripts/patches.sh reset                  # clean tree at the pinned commit
cd upstream
base=$(git rev-parse HEAD)
git switch -c dopame
git am ../patches/*.patch                 # the current patches, one commit each (skip if there are none yet)
# edit, then commit just this change (or git rebase -i "$base" to amend an older one)
git commit -am "Short topic: what and why"
rm -f ../patches/*.patch
git format-patch "$base" -o ../patches    # regenerates them numbered 0001, 0002, … in order: rename each back to
                                          # its name here (the fifth, 0005-…, is 0010-no-ytdlp-update-without-imports)
git switch --detach "$base" && git branch -D dopame
cd .. && scripts/patches.sh check
```

`0001-bun-lockfile.patch` is generated, not hand-written: it adds the `bun.lock` that `bun install --lockfile-only`
migrates from upstream's `pnpm-lock.yaml`, with the workspaces trimmed to `packages/*` and `server` in
`package.json` (the client is not built from source). To refresh it after changing the dependencies:

```sh
scripts/patches.sh reset && cd upstream
bun install --lockfile-only                # migrates pnpm-lock.yaml and copies pnpm-workspace.yaml into package.json
# edit package.json: "workspaces": ["packages/*", "server"]; delete "patchedDependencies" and "trustedDependencies"
bun install --lockfile-only                # rewrites bun.lock for the trimmed workspaces
git add package.json bun.lock && git commit -m "Bun lockfile: …"   # then format-patch as above
```

`upstream/node_modules` is installed with `--ignore-scripts`: no dependency's install script runs (see
`scripts/build-upstream.sh` for the native addon allowlist and the packages pruned from the production install).
