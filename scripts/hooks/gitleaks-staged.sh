#!/bin/sh
# Pre-commit leak guard (reddoor-workspace P1-148): scans the staged changes
# with gitleaks and blocks the commit on a possible secret, so a key is stopped
# before it reaches a commit at all. CI runs the same scan (reddoorla/.github
# ci.yml) as the backstop.
#
# gitleaks is a Go binary, not an npm package, so this fetches a pinned
# release on first use into ~/.cache/reddoor-gitleaks and checks its sha256.
# Where it cannot (offline, an unknown platform), it says so and lets the
# commit through rather than blocking all work; CI still scans.
#
# Values are never printed: gitleaks runs with --redact.
set -eu

version=8.30.1
case "$(uname -s)_$(uname -m)" in
  Darwin_arm64) asset=darwin_arm64 sum=b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5 ;;
  Darwin_x86_64) asset=darwin_x64 sum=dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709 ;;
  Linux_x86_64) asset=linux_x64 sum=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb ;;
  Linux_aarch64 | Linux_arm64) asset=linux_arm64 sum=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080 ;;
  *)
    echo "pre-commit: no gitleaks build for $(uname -s) $(uname -m), so the staged files were not scanned for secrets (CI still scans)"
    exit 0
    ;;
esac

root=$(git rev-parse --show-toplevel)
cache="${XDG_CACHE_HOME:-${HOME:-/tmp}/.cache}/reddoor-gitleaks/$version"
bin="$cache/gitleaks"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

not_scanned() {
  echo "pre-commit: $1, so the staged files were not scanned for secrets (CI still scans)"
  exit 0
}

if [ ! -x "$bin" ]; then
  url="https://github.com/gitleaks/gitleaks/releases/download/v$version/gitleaks_${version}_$asset.tar.gz"
  curl -sSfL --retry 2 -o "$tmp/gitleaks.tar.gz" "$url" 2>/dev/null ||
    not_scanned "could not download gitleaks $version"
  if command -v sha256sum >/dev/null 2>&1; then
    got=$(sha256sum "$tmp/gitleaks.tar.gz") || not_scanned "sha256sum failed"
  elif command -v shasum >/dev/null 2>&1; then
    got=$(shasum -a 256 "$tmp/gitleaks.tar.gz") || not_scanned "shasum failed"
  else
    not_scanned "no sha256 tool to check the gitleaks download"
  fi
  if [ "${got%% *}" != "$sum" ]; then
    echo "pre-commit: the gitleaks $version download did not match its pinned sha256; refusing to run it" >&2
    exit 1
  fi
  tar -xzf "$tmp/gitleaks.tar.gz" -C "$tmp" gitleaks || not_scanned "could not unpack gitleaks"
  # Copy into the cache under a private name, then rename within the same
  # directory, which is atomic: a concurrent or interrupted first run never
  # leaves a half-written binary at $bin.
  mkdir -p "$cache" 2>/dev/null && cp "$tmp/gitleaks" "$bin.$$" && chmod +x "$bin.$$" && mv -f "$bin.$$" "$bin" ||
    not_scanned "could not install gitleaks into $cache"
fi

# No --verbose: it prints about 25 characters around a finding, which can be
# a neighbouring password even when the matched value is redacted. Only rule,
# file, line and fingerprint are printed, from a template report.
printf '%s' '{{range .}}pre-commit: gitleaks {{.RuleID}} at {{.File}}:{{.StartLine}} (fingerprint {{.Fingerprint}}){{"\n"}}{{end}}' >"$tmp/report.tmpl"
set +e
"$bin" git --pre-commit --staged --redact --no-banner --no-color --log-level error \
  --exit-code 3 --config "$root/.gitleaks.toml" \
  --report-format template --report-template "$tmp/report.tmpl" --report-path "$tmp/report.txt" \
  "$root" >/dev/null 2>&1
rc=$?
set -e
case $rc in
  0) exit 0 ;;
  3)
    cat "$tmp/report.txt" >&2
    echo "pre-commit: gitleaks found a possible secret in the staged changes (value withheld)." >&2
    echo "pre-commit: unstage it and keep it in an environment variable. If it is public by design, add its fingerprint to .gitleaksignore (file:rule:line, so it stops matching if the line moves)." >&2
    exit 1
    ;;
  *)
    # A broken cached binary would otherwise fail every run: drop it so the
    # next commit downloads a fresh one. A binary that still runs is kept,
    # since the failure is elsewhere (a bad .gitleaks.toml, say).
    if ! "$bin" version >/dev/null 2>&1; then
      rm -f "$bin"
    fi
    not_scanned "gitleaks failed (exit $rc)"
    ;;
esac
