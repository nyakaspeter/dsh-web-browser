#!/usr/bin/env bash
# Used by .github/workflows/release.yml, which runs it on every push to main.
#   release.sh pick     calculate the version from the commits and bump to it
#   release.sh publish  push the bump, if any, and create the tag and release
set -euo pipefail

version() { node -p "require('./package.json').version"; }
tagged() { git rev-parse -q --verify "refs/tags/v$1^{commit}" || true; }
output() { echo "$1" | tee -a "${GITHUB_OUTPUT:-/dev/null}"; }

# How far the commits since version $1 raise it, by their conventional titles.
# Every push is released, so anything that is not a feature counts as a patch.
level() {
  local titles bodies
  titles=$(git log --format=%s "v$1..HEAD")
  bodies=$(git log --format=%b "v$1..HEAD")
  if grep -qiE '^[a-z]+(\([^)]*\))?!: ' <<<"$titles" ||
    grep -qE '^BREAKING[ -]CHANGE: ' <<<"$bodies"; then
    # Before 1.0.0 a breaking change raises the middle number.
    case $1 in 0.*) echo minor ;; *) echo major ;; esac
  elif grep -qiE '^feat(\([^)]*\))?: ' <<<"$titles"; then
    echo minor
  else
    echo patch
  fi
}

pick() {
  # A version without a tag was set on purpose, such as 1.0.0: use it as pushed.
  if [ -z "$(tagged "$(version)")" ]; then
    output "version=$(version)"
    return
  fi
  # Otherwise release the tip of main, where the bump can be added.
  git fetch -q --tags origin main
  git checkout -q --detach FETCH_HEAD
  local current tag
  current=$(version)
  tag=$(tagged "$current")
  if [ "$tag" = "$(git rev-parse HEAD)" ] && gh release view "v$current" >/dev/null 2>&1; then
    echo "v$current already covers this push."
    return
  fi
  if [ -n "$tag" ] && [ "$tag" != "$(git rev-parse HEAD)" ]; then
    npm version "$(level "$current")" --no-git-tag-version >/dev/null
    git -c user.name='github-actions[bot]' \
      -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
      commit -qam "chore(release): $(version)"
    output "bumped=true"
  fi
  output "version=$(version)"
}

# The commit titles since the previous version, without the automatic bump.
notes() {
  local previous range=HEAD
  previous=$(git describe --tags --abbrev=0 --match 'v*' HEAD^ 2>/dev/null || true)
  [ -z "$previous" ] || range="$previous..HEAD"
  git log --reverse --format='- %s (%h)' -E --invert-grep \
    --grep='^chore\(release\): ' "$range"
  [ -z "$previous" ] ||
    printf '\n**Full Changelog**: https://github.com/%s/compare/%s...v%s\n' \
      "$GITHUB_REPOSITORY" "$previous" "$(version)"
}

publish() {
  local tag
  tag="v$(version)"
  if [ "${BUMPED:-}" = true ] && ! git push origin HEAD:refs/heads/main; then
    git fetch -q origin main
    [ "$(git rev-parse FETCH_HEAD)" != "$(git rev-parse HEAD^)" ] || exit 1
    echo "::notice::main moved on during the tests; the run for the newer push releases both."
    return
  fi
  # GitHub creates the tag together with the release, so neither exists alone.
  gh release create "$tag" ./*.tgz --target "$(git rev-parse HEAD)" \
    --title "$tag" --notes "$(notes)"
}

case "${1:-}" in
  pick | notes | publish) "$1" ;;
  *) echo "usage: release.sh pick|notes|publish" >&2 && exit 2 ;;
esac
