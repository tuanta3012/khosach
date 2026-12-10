#!/usr/bin/env bash
set -o pipefail

task="${1:-}"
case "$task" in
  assembleRelease|bundleRelease) ;;
  *)
    echo "::error::Unsupported Gradle release task: $task"
    exit 2
    ;;
esac

max_attempts=3
log_file="${RUNNER_TEMP:-/tmp}/gradle-${task}.log"

for ((attempt = 1; attempt <= max_attempts; attempt++)); do
  echo "Gradle task $task (attempt $attempt/$max_attempts)"
  ./gradlew "$task" --no-daemon 2>&1 | tee "$log_file"
  status=${PIPESTATUS[0]}

  if [ "$status" -eq 0 ]; then
    exit 0
  fi

  if [ "$attempt" -ge "$max_attempts" ] || ! grep -Eqi 'status code 429|HTTP 429|Too Many Requests' "$log_file"; then
    exit "$status"
  fi

  delay=$((attempt * 20))
  echo "::warning::Maven Central rate-limited dependency downloads (HTTP 429); retrying in ${delay}s."
  sleep "$delay"
done
