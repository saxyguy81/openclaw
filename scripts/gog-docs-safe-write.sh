#!/usr/bin/env bash
# Safely replace Google Docs content through gog with one write operation.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  gog-docs-safe-write.sh --doc DOC_ID --file CONTENT_FILE [options]

Options:
  --account EMAIL          Google account to pass through GOG_ACCOUNT.
  --mode write             Whole-body replacement with `gog docs write` (default).
  --mode find-replace      Replace existing text from --find-file with --file.
  --find-file PATH         Existing text to replace in find-replace mode.
  --backup-title TITLE     Backup title for `gog docs copy`.
  --no-backup              Skip backup copy.
  --dry-run                Print the planned command; do not call mutating gog commands.
  --skip-unchanged-check   Do not export/compare before whole-body writes.
  --max-attempts N         Attempts for the single write operation (default: 4).
  --initial-delay SECONDS  Delay before first retry after 429 (default: 65).
  --help                   Show this help.

This wrapper intentionally never calls `gog docs clear`.
EOF
}

doc_id=""
content_file=""
find_file=""
account="${GOG_ACCOUNT:-}"
mode="write"
backup_title=""
make_backup=true
dry_run=false
check_unchanged=true
max_attempts=4
initial_delay=65

while [[ $# -gt 0 ]]; do
  case "$1" in
    --doc)
      doc_id="${2:-}"
      shift 2
      ;;
    --file)
      content_file="${2:-}"
      shift 2
      ;;
    --find-file)
      find_file="${2:-}"
      shift 2
      ;;
    --account)
      account="${2:-}"
      shift 2
      ;;
    --mode)
      mode="${2:-}"
      shift 2
      ;;
    --backup-title)
      backup_title="${2:-}"
      shift 2
      ;;
    --no-backup)
      make_backup=false
      shift
      ;;
    --dry-run)
      dry_run=true
      shift
      ;;
    --skip-unchanged-check)
      check_unchanged=false
      shift
      ;;
    --max-attempts)
      max_attempts="${2:-}"
      shift 2
      ;;
    --initial-delay)
      initial_delay="${2:-}"
      shift 2
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "$doc_id" || -z "$content_file" ]]; then
  usage >&2
  exit 2
fi

if [[ "$mode" != "write" && "$mode" != "find-replace" ]]; then
  echo "Unsupported mode: $mode" >&2
  exit 2
fi

if [[ ! -f "$content_file" ]]; then
  echo "Content file not found: $content_file" >&2
  exit 2
fi

if [[ ! -s "$content_file" ]]; then
  echo "Refusing to write an empty content file: $content_file" >&2
  exit 2
fi

if [[ "$mode" == "find-replace" ]]; then
  if [[ -z "$find_file" || ! -f "$find_file" ]]; then
    echo "--mode find-replace requires --find-file PATH" >&2
    exit 2
  fi
  if [[ ! -s "$find_file" ]]; then
    echo "Refusing to replace an empty find file: $find_file" >&2
    exit 2
  fi
fi

if ! [[ "$max_attempts" =~ ^[0-9]+$ ]] || (( max_attempts < 1 )); then
  echo "--max-attempts must be a positive integer" >&2
  exit 2
fi

if ! [[ "$initial_delay" =~ ^[0-9]+$ ]] || (( initial_delay < 1 )); then
  echo "--initial-delay must be a positive integer" >&2
  exit 2
fi

if [[ -n "$account" ]]; then
  export GOG_ACCOUNT="$account"
fi

if [[ -z "${GOG_ACCOUNT:-}" ]]; then
  echo "Missing --account or GOG_ACCOUNT" >&2
  exit 2
fi

if [[ -z "$backup_title" ]]; then
  backup_title="Backup before safe gog docs write $(date '+%Y-%m-%d %H:%M:%S')"
fi

declare -a write_cmd
if [[ "$mode" == "write" ]]; then
  write_cmd=(gog docs write "$doc_id" --file "$content_file" --no-input)
else
  find_text="$(cat "$find_file")"
  write_cmd=(gog docs find-replace "$doc_id" "$find_text" --content-file "$content_file" --format markdown --first --no-input)
fi

echo "doc: $doc_id"
echo "mode: $mode"
echo "content: $content_file ($(wc -c < "$content_file" | tr -d ' ') bytes)"
if [[ "$mode" == "find-replace" ]]; then
  echo "find: $find_file ($(wc -c < "$find_file" | tr -d ' ') bytes)"
fi

if $dry_run; then
  echo "dry-run: no mutating gog commands will be run"
  if $make_backup; then
    printf 'would backup: GOG_ACCOUNT=%q gog docs copy %q %q --json --no-input\n' "$GOG_ACCOUNT" "$doc_id" "$backup_title"
  fi
  printf 'would write: GOG_ACCOUNT=%q' "$GOG_ACCOUNT"
  printf ' %q' "${write_cmd[@]}"
  printf '\n'
  exit 0
fi

if [[ "$mode" == "write" && "$check_unchanged" == true ]]; then
  current_file="$(mktemp "${TMPDIR:-/tmp}/gog-docs-current.XXXXXX.txt")"
  cleanup_current_file() {
    rm -f "$current_file"
  }
  trap cleanup_current_file EXIT

  if gog docs export "$doc_id" --format txt --out "$current_file" >/dev/null; then
    if cmp -s "$current_file" "$content_file"; then
      echo "unchanged: exported document already matches content file; skipped backup and write"
      exit 0
    fi
  else
    echo "warning: could not export current document for unchanged check; continuing with backup/write" >&2
  fi
fi

if $make_backup; then
  gog docs copy "$doc_id" "$backup_title" --json --no-input
fi

attempt=1
delay="$initial_delay"
last_output=""
while (( attempt <= max_attempts )); do
  set +e
  last_output="$("${write_cmd[@]}" 2>&1)"
  status=$?
  set -e
  printf '%s\n' "$last_output"

  if (( status == 0 )); then
    if [[ "$mode" == "find-replace" ]] && grep -Eq $'replacements\t0|"replacements"[[:space:]]*:[[:space:]]*0' <<<"$last_output"; then
      echo "find-replace matched zero occurrences; document was not changed by the requested replacement" >&2
      exit 3
    fi
    exit 0
  fi

  if ! grep -Eqi '(^|[^0-9])429([^0-9]|$)|rateLimitExceeded|Quota exceeded' <<<"$last_output"; then
    exit "$status"
  fi

  if (( attempt == max_attempts )); then
    echo "Docs write quota still exceeded after $attempt attempt(s)" >&2
    exit "$status"
  fi

  echo "Docs write quota exceeded; retrying same operation in ${delay}s (attempt $((attempt + 1))/$max_attempts)" >&2
  sleep "$delay"
  delay=$(( delay * 2 ))
  attempt=$(( attempt + 1 ))
done
