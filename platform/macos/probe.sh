#!/bin/bash
set -eu

if [ "$(/usr/bin/uname -s)" != Darwin ]; then
  printf '%s\n' 'This probe requires macOS.' >&2
  exit 2
fi

orca_command="${ORCA_CLI_COMMAND:-orca}"
for command in jq "$orca_command"; do
  if ! command -v "$command" >/dev/null 2>&1; then
    printf 'Missing required executable: %s\n' "$command" >&2
    exit 2
  fi
done

printf 'os=macos %s\n' "$(/usr/bin/sw_vers -productVersion)"
printf 'arch=%s\n' "$(/usr/bin/uname -m)"
printf 'orca=%s\n' "$("$orca_command" --version)"

runtime="$("$orca_command" status --json 2>/dev/null || true)"
printf '%s\n' "$runtime" | jq -es '
  if length != 1 then {ok:false, error:"no_json_response"}
  else .[0] | {
    ok, running:.result.app.running, reachable:.result.runtime.reachable,
    error:.error.code
  } end'

providers="$("$orca_command" agent installed --json 2>/dev/null || true)"
printf '%s\n' "$providers" | jq -es '
  if length != 1 then {ok:false, error:"no_json_response"}
  else .[0] | {
    ok, agents:[.result.agents[]? | {id, default}], error:.error.code
  } end'

printf 'smb_or_nfs_mounts=%s\n' "$(/sbin/mount -t smbfs,nfs | /usr/bin/awk 'END {print NR}')"
if command -v tailscale >/dev/null 2>&1; then
  state="$(tailscale status --json 2>/dev/null || true)"
  printf '%s\n' "$state" | jq -es '
    if length != 1 then {tailscale:"unverified"}
    else .[0] | {
      tailscale:.BackendState, hasTailnet:(.CurrentTailnet != null),
      healthCount:(.Health // [] | length)
    } end'
else
  printf '%s\n' '{"tailscale":"cli_missing"}'
fi
