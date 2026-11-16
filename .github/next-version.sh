#!/usr/bin/env bash
# Prints the version of the next build: major.minor from the VERSION file, and a patch number one
# above the highest v<major>.<minor>.<patch> tag on the remote, or 0 if there is none yet.
# Run from the repository root. The remote defaults to origin.
set -euo pipefail

base=$(tr -d '[:space:]' < VERSION)
if [[ ! $base =~ ^[0-9]+\.[0-9]+$ ]]; then
  echo "The VERSION file must hold major.minor, like 0.1. It holds \"$base\"." >&2
  exit 1
fi

# Annotated tags are listed a second time as v1.2.3^{}; the pattern takes only names that end in the number.
last=$(git ls-remote --tags "${1:-origin}" "refs/tags/v$base.*" | sed -nE "s|.*refs/tags/v${base//./\\.}\.([0-9]+)$|\1|p" | sort -n | tail -1)
echo "$base.$((${last:--1} + 1))"
