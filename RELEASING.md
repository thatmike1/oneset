# Releasing

1. `pnpm gate` green, then bump `version` in `package.json` and commit `chore: release X.Y.Z`.
2. The npm account's second factor is a passkey, so there is no code to type. npm 10 only asks for a typed code; npm 11 opens a browser approval instead:

   ```bash
   npm login --auth-type=web              # once, if `npm whoami` answers 401
   npx -y npm@11 publish --auth-type=web  # prints an approval URL; approve with the passkey
   ```

   It needs a terminal. From a script, wrap it: `script -qfc "npx -y npm@11 publish --auth-type=web" /tmp/publish.log`.
3. `git tag -a vX.Y.Z -m "oneset X.Y.Z" && git push origin vX.Y.Z`.
4. The registry can take several minutes to serve the new tarball after `+ oneset@X.Y.Z`. pnpm's minimum release age also holds a fresh version back, so an app installing it right away needs `minimumReleaseAgeExclude: [oneset@X.Y.Z]` in its `pnpm-workspace.yaml`.
