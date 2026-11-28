#!/usr/bin/env bash
set -euo pipefail
# Job-local readback. Do not remove anything here; a failed teardown must stay visible.
: "${RUNNER_TEMP:?}" "${E2E_WORKDIR:?}"
test "$E2E_WORKDIR" = "$RUNNER_TEMP/competition-archive-project"
containers=$(docker ps -a --format '{{.Names}}')
volumes=$(docker volume ls --format '{{.Name}}')
if printf '%s\n' "$containers" "$volumes" | grep -Eq '^supabase_.*_hereford-cup-disposable-e2e$'; then
  printf '%s\n' 'A disposable competition container or volume remains.' >&2; exit 1
fi
if test -f "$RUNNER_TEMP/competition-volumes"; then
  while IFS= read -r name; do
    if test -n "$name" && grep -Fxq -- "$name" <<< "$volumes"; then
      printf '%s\n' 'A recorded competition database volume remains.' >&2; exit 1
    fi
  done < "$RUNNER_TEMP/competition-volumes"
fi
if supabase status --workdir "$E2E_WORKDIR" >/dev/null 2>&1; then exit 1; fi
printf '%s\n' 'Standalone competition stack stopped; no project containers or database volumes remain.'
