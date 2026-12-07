#!/usr/bin/env bash
#
# Verify that all plugin version sources agree.
# Exits non-zero if any disagree; prints a table either way.

set -euo pipefail
cd "$(dirname "$0")/.."

if ! command -v jq >/dev/null 2>&1; then
  echo "error: jq is required (brew install jq / apt-get install jq)" >&2
  exit 2
fi

read_version() {
  local value
  if ! value=$(jq -ser 'select(length == 1) | .[0].version | select(type == "string" and length > 0 and test("^[^[:space:]]+$"))' "$1"); then
    echo "error: $1 must contain one nonempty version string" >&2
    return 1
  fi
  printf '%s' "$value"
}
v_pkg=$(read_version package.json)
v_plugin=$(read_version .claude-plugin/plugin.json)

printf "%-40s %s\n" "File" "Version"
printf "%-40s %s\n" "----" "-------"
printf "%-40s %s\n" "package.json"               "$v_pkg"
printf "%-40s %s\n" ".claude-plugin/plugin.json" "$v_plugin"

all="$v_pkg $v_plugin"
uniq=$(printf '%s\n' $all | sort -u | wc -l | tr -d ' ')

if [ "$uniq" != "1" ]; then
  echo
  echo "FAIL: version sources disagree." >&2
  exit 1
fi

echo
echo "OK: all version sources agree on $v_pkg"
