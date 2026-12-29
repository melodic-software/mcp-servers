#!/bin/sh
shared_biome="$(git rev-parse --git-path info/lefthook-remotes/standards-main)/components/biome/biome.sh"
if [ ! -f "$shared_biome" ]; then
  echo "$shared_biome is missing, so Biome did not run. Fix: run 'lefthook install' in this repository. Not a fix: a copy of the shared rules here, or skipping this check." >&2
  exit 1
fi
exec sh "$shared_biome" "$@"
