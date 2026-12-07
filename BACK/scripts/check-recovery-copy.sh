#!/bin/bash
# Called over SSH on the MVP host. Inputs are a checksum-pinned archive and a unique QA suffix.
set -Eeuo pipefail
umask 077
tag=$1
[[ $tag =~ ^recovery_[0-9a-f]{12}$ ]]
qa="qa_$tag"
state="/var/backups/cyber-mvp/$tag"
base=$(readlink -f /opt/cyber-mvp/current)
[[ "$base" == /opt/cyber-mvp/releases/* ]]
test ! -e "$state"
install -d -m 700 "$state"
set -a
source /etc/cyber-mvp/app.env
set +a
db=${DATABASE_URL##*/}
[[ "$db" == italon_* && "$db" != "$qa" ]]
runuser -u postgres -- pg_dump -Fc "$db" > "$state/before.dump"
pg_restore -l "$state/before.dump" >/dev/null
runuser -u postgres -- createdb -O cyber_mvp "$qa"
sandbox=$(mktemp -d /var/tmp/cyber-recovery-XXXXXXXX)
cleanup(){
  runuser -u postgres -- dropdb "$qa"
  # Only this invocation's private extracted release is removed.
  [[ "$sandbox" == /var/tmp/cyber-recovery-???????? ]] && rm -rf -- "$sandbox"
}
trap cleanup EXIT
runuser -u postgres -- pg_restore --exit-on-error -d "$qa" < "$state/before.dump"
cp -a "$base/." "$sandbox/"
cd "$sandbox"
tar -xzf "/home/headadmin/$tag.tgz"
chown -R root:cyber-mvp "$sandbox"
chmod -R u=rwX,g=rX,o= "$sandbox"
export DATABASE_URL="${DATABASE_URL%/*}/$qa" WAVE1_TEST_PG_URL="${DATABASE_URL%/*}/$qa"
printf '%s\n' "QA=$qa source=$base"
runuser -u cyber-mvp --preserve-environment -- /usr/local/bin/node scripts/wave1-smoke.mjs --recovery-copy >"$state/acceptance.log" 2>&1 || {
  grep -E '^PASS|AssertionError|Expected|actual:|expected:|^Error:|^error:' "$state/acceptance.log" | tail -15
  exit 1
}
grep '^PASS' "$state/acceptance.log"
printf '%s\n' "Evidence: $state/acceptance.log"
