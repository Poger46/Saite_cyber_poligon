#!/bin/bash
# Baseline regression on a restored QA copy of the live database.
# The live database is only dumped (read-only). Nothing is written to it.
# Run as root on the MVP host. See HANDOFF-codex.md, section 5.
set -uo pipefail
umask 077
tag=$(openssl rand -hex 6)
qa="qa_recovery_$tag"
state="/var/backups/cyber-mvp/regress_$tag"
install -d -m 700 "$state"
set -a
source /etc/cyber-mvp/app.env
set +a
db=${DATABASE_URL##*/}
echo "live=$db qa=$qa state=$state"
runuser -u postgres -- pg_dump -Fc "$db" > "$state/source.dump" || { echo "DUMP FAILED"; exit 1; }
pg_restore -l "$state/source.dump" >/dev/null || { echo "DUMP INVALID"; exit 1; }
runuser -u postgres -- createdb -O cyber_mvp "$qa"
cleanup(){ runuser -u postgres -- dropdb "$qa" 2>/dev/null; [[ "${sandbox:-}" == /var/tmp/cyber-regress-???????? ]] && rm -rf -- "$sandbox"; }
trap cleanup EXIT
runuser -u postgres -- pg_restore --exit-on-error -d "$qa" < "$state/source.dump" || { echo "RESTORE FAILED"; exit 1; }
sandbox=$(mktemp -d /var/tmp/cyber-regress-XXXXXXXX)
base=$(readlink -f /opt/cyber-mvp/current)
cp -a "$base/." "$sandbox/"
chown -R root:cyber-mvp "$sandbox"
chmod -R u=rwX,g=rX,o= "$sandbox"
echo "code=$base"
export DATABASE_URL="${DATABASE_URL%/*}/$qa" WAVE1_TEST_PG_URL="${DATABASE_URL%/*}/$qa"
cd "$sandbox"
run(){
  local name=$1 flag=$2 suite=$3
  local log="$state/$name.log"
  if [[ -n "$suite" ]]; then
    ECONOMY_SUITE="$suite" runuser -u cyber-mvp --preserve-environment -- /usr/local/bin/node scripts/wave1-smoke.mjs "$flag" >"$log" 2>&1
  else
    runuser -u cyber-mvp --preserve-environment -- /usr/local/bin/node scripts/wave1-smoke.mjs "$flag" >"$log" 2>&1
  fi
  local rc=$?
  echo "== $name rc=$rc"
  grep -E '^PASS|^FAIL|AssertionError|^Error' "$log" | tail -6
}
# Browser-dependent suites need WAVE1_BROWSER_DRIVER/WAVE1_BROWSER_EXE or WAVE1_TWO_TAB_BRIDGE=1.
run equipment-lot --economy-audit-copy equipment-lot
run unsold-equipment --economy-audit-copy unsold-equipment
run equipment-buyer-default --economy-audit-copy equipment-buyer-default
run equipment-relot --economy-audit-copy equipment-relot
run unsold-variations --economy-audit-copy unsold-variations
# equipment-raid is two suites, not one.
run equipment --economy-audit-copy equipment
run raid --economy-audit-copy raid
run bids --bids-copy ""
run recovery --recovery-copy ""
echo "DONE state=$state"
