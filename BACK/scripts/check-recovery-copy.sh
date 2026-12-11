#!/bin/bash
# Called over SSH on the MVP host. Inputs are a checksum-pinned archive and a unique QA suffix.
set -Eeuo pipefail
umask 077
tag=$1
[[ $tag =~ ^recovery_[0-9a-f]{12}$ ]]
mode=${2:-verify}
[[ "$mode" == gateway-discovery || "$mode" == sale-proposals || "$mode" == transfer-regression || "$mode" == verify || "$mode" == publish || "$mode" == cascade || "$mode" == kit-restart || "$mode" == kit-decisions || "$mode" == kit-lower || "$mode" == kit-boundaries || "$mode" == economy-audit || "$mode" == support-requote || "$mode" == support-shortage || "$mode" == published-shortage || "$mode" == gateway-tie || "$mode" == gateway-matrix || "$mode" == equipment-buyer-default || "$mode" == equipment-relot || "$mode" == unsold-variations || "$mode" == unsold-equipment || "$mode" == equipment-lot || "$mode" == equipment-raid || "$mode" == equipment-verify || "$mode" == equipment-publish ]]
qa="qa_$tag"
state="/var/backups/cyber-mvp/$tag"
base=$(readlink -f /opt/cyber-mvp/current)
[[ "$base" == /opt/cyber-mvp/releases/* ]]
test ! -e "$state"
install -d -m 700 "$state"
if [[ "$mode" == publish ]]; then
  test "$base" = /opt/cyber-mvp/releases/recovery_04c0981ae46e
fi
if [[ "$mode" == equipment-publish ]]; then
  test "$base" = /opt/cyber-mvp/releases/recovery_8f893e1cb7ae
fi
set -a
source /etc/cyber-mvp/app.env
set +a
db=${DATABASE_URL##*/}
[[ "$db" == italon_* && "$db" != "$qa" ]]
if [[ "$mode" == transfer-regression && -n "${4:-}" ]]; then
  [[ "$4" =~ ^recovery_[0-9a-f]{12}$ ]]
  ln "/var/backups/cyber-mvp/$4/before.dump" "$state/before.dump"
else
  runuser -u postgres -- pg_dump -Fc "$db" > "$state/before.dump"
fi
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
live_url="$DATABASE_URL"
export DATABASE_URL="${DATABASE_URL%/*}/$qa" WAVE1_TEST_PG_URL="${DATABASE_URL%/*}/$qa"
printf '%s\n' "QA=$qa source=$base"
apply_sale_schema(){
  if [[ -f sql/024_raid_rewards.sql ]]; then
    runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -d "$qa" -c 'SET ROLE cyber_mvp' -f - < sql/024_raid_rewards.sql
  fi
  if [[ -f sql/023_transfer_receipts.sql ]]; then
    runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -d "$qa" -c 'SET ROLE cyber_mvp' -f - < sql/023_transfer_receipts.sql
  fi
  if [[ -f sql/022_raid_defense.sql ]]; then
    runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -d "$qa" -c 'SET ROLE cyber_mvp' -f - < sql/022_raid_defense.sql
  fi
  runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -d "$qa" -c 'SET ROLE cyber_mvp' -f - < sql/019_voluntary_sale.sql
  if [[ -f sql/020_sale_settlement.sql ]]; then
    runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -d "$qa" -c 'SET ROLE cyber_mvp' -f - < sql/020_sale_settlement.sql
  fi
  if [[ -f sql/021_first_storage_start.sql ]]; then
    runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -d "$qa" -c 'SET ROLE cyber_mvp' -f - < sql/021_first_storage_start.sql
  fi
  if [[ -f sql/025_game_backdoors.sql ]]; then
    runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -d "$qa" -c 'SET ROLE cyber_mvp' -f - < sql/025_game_backdoors.sql
  fi
}
if [[ -f sql/019_voluntary_sale.sql && "$mode" != sale-proposals && "$mode" != transfer-regression ]]; then
  apply_sale_schema > "$state/sale-schema.log"
fi
if [[ "$mode" == sale-proposals ]]; then
  for pass in 1 2; do
    apply_sale_schema > "$state/migration-$pass.log"
  done
  runuser -u postgres -- pg_dump -Fc "$qa" > "$state/with-sale-schema.dump"
  runuser -u postgres -- dropdb "$qa"
  runuser -u postgres -- createdb -O cyber_mvp "$qa"
  runuser -u postgres -- pg_restore --exit-on-error -d "$qa" < "$state/with-sale-schema.dump"
  export WAVE1_TWO_TAB_BRIDGE=1
  log="$state/sale-proposals.log"
  ECONOMY_SUITE=sale-proposals runuser -u cyber-mvp --preserve-environment -- /usr/local/bin/node scripts/wave1-smoke.mjs --economy-audit-copy 2>>"$log" |
    while IFS= read -r line; do
      case "$line" in 'QA_TWO_TABS '*) printf '%s\n' "$line" ;; *) printf '%s\n' "$line" >>"$log" ;; esac
    done || { tail -18 "$log"; exit 1; }
  grep '^PASS' "$log"
  grep -q '^PASS sale proposal expiry' "$log"
  grep -q '^PASS AT-63 acceptance:' "$log"
  grep -q '^PASS AT-63 replacement:' "$log"
  grep -q '^PASS AT-63 cold start:' "$log"
  grep -q '^PASS AT-63 storage restart:' "$log"
  grep -q '^PASS AT-63 storage outage:' "$log"
  grep -q '^PASS AT-63 outage default: free=6,' "$log"
  grep -q '^PASS AT-63 outage default: free=10,' "$log"
  grep -q '^PASS AT-63 outage recovery: debt=6,' "$log"
  grep -q '^PASS AT-63 outage recovery: debt=8,' "$log"
  for debt in 6 8; do
    grep -q "^PASS AT-63 stopped storage: originalDebt=$debt," "$log"
    grep -q "^PASS AT-63 unfunded GPU: originalDebt=$debt," "$log"
    for shortage in 0 1; do
      grep -q "^PASS AT-63 first bills: originalDebt=$debt, shortBy=$shortage," "$log"
    done
  done
  for debt in 9 8; do
    grep -q "^PASS AT-63 sale exactly at 420: previous debt=$debt," "$log"
    grep -q "^PASS AT-63 sale exactly at 480: previous debt=$debt," "$log"
    grep -q "^PASS AT-63 sale exactly at 540: previous debt=$debt," "$log"
    grep -q "^PASS AT-63 sale at 419: previous debt=$debt," "$log"
    grep -q "^PASS AT-63 sale at 479: previous debt=$debt," "$log"
    grep -q "^PASS AT-63 sale at 539: previous debt=$debt," "$log"
    grep -q "^PASS AT-63 sale at 599: previous debt=$debt," "$log"
    for minute in 360 420 480 540; do
      grep -q "^PASS AT-63 recovery after exact sale: previous debt=$debt, minute=$minute," "$log"
    done
    grep -q "^PASS AT-63 sale exactly at 360: previous debt=$debt," "$log"
    grep -q "^PASS AT-63 top-up at 359: debt=$debt," "$log"
    grep -q "^PASS AT-63 short recovery after 300: debt=$debt," "$log"
    grep -q "^PASS AT-63 recovery after 300: debt=$debt," "$log"
  done
  echo "Evidence: $state"
  exit 0
fi
if [[ "$mode" == transfer-regression || "$mode" == gateway-discovery ]]; then
  export WAVE1_TWO_TAB_BRIDGE=1
  suites=(equipment raid equipment-lot unsold-equipment unsold-variations equipment-relot equipment-buyer-default bids recovery)
  if [[ "$mode" == gateway-discovery ]]; then
    suites=()
    for pair in fifth-error fourth-retry fourth-error third-retry third-error final-retry second-error retry error; do
      if [[ -z "${4:-}" || "$4" == "$pair" ]]; then
        suites+=("raid-history-old-before-$pair" "raid-history-old-after-$pair")
      fi
    done
    if [[ "${4:-}" == raid-rewards ]]; then suites=(raid-rewards map-raid raid); fi
    if [[ "${4:-}" == map-raid-memory ]]; then suites=(map-raid-memory); fi
    if [[ "${4:-}" == map-visibility ]]; then suites=(player-controls gateway-discovery segment map-raid); fi
    if [[ -z "${4:-}" || "${4:-}" == raid-release ]]; then suites+=(raid-release gateway-entry-deadline); fi
    if [[ -z "${4:-}" || "${4:-}" == game-backdoor ]]; then suites+=(game-backdoor game-backdoor-restart game-backdoor-restart-early); fi
    if [[ -z "${4:-}" || "${4:-}" == raid-shared-quota ]]; then suites+=(raid-shared-quota); fi
    if [[ -z "${4:-}" || "${4:-}" == raid-transfer-boundaries ]]; then suites+=(raid-transfer-expiry raid-transfer-sale); fi
    (( ${#suites[@]} > 0 ))
    if [[ -z "${4:-}" ]]; then
      suites+=(raid-history-old-first raid-history-new-first raid-history-reopen raid-after-commit raid-defense-crash raid-defense-restart raid-defense-tie raid-defense raid-rewards map-raid map-raid-memory segment gateway-discovery raid transfers)
    fi
  fi
  for suite in "${suites[@]}"; do
    if [[ "$suite" != equipment ]]; then
      runuser -u postgres -- dropdb "$qa"
      runuser -u postgres -- createdb -O cyber_mvp "$qa"
      runuser -u postgres -- pg_restore --exit-on-error -d "$qa" < "$state/before.dump"
    fi
    if [[ -f sql/019_voluntary_sale.sql ]]; then
      apply_sale_schema > "$state/$suite-migration.log"
    fi
    flag=--economy-audit-copy
    case "$suite" in
      player-controls) marker='PASS player controls';;
      gateway-discovery) marker='PASS gateway discovery';;
      segment) marker='PASS internal segment';;
      map-raid) marker='PASS map raid';;
      map-raid-memory) marker='PASS raid memory';;
      game-backdoor) marker='PASS game backdoor';;
      raid-release) marker='PASS raid release';;
      gateway-entry-deadline) marker='PASS exact gateway deadline concurrent';;
      game-backdoor-restart) marker='PASS game backdoor restart';;
      game-backdoor-restart-early) marker='PASS game backdoor early restart';;
      raid-shared-quota) marker='PASS shared quota';;
      raid-transfer-expiry) marker='PASS transfer expiry';;
      raid-transfer-sale) marker='PASS transfer sale';;
      raid-rewards) marker='PASS raid rewards';;
      raid-defense) marker='PASS late revocation';;
      raid-defense-tie) marker='PASS raid defense tie: first=delivery';;
      raid-history-reopen) marker='PASS reopened history:';;
      raid-history-old-before-fifth-error) marker='PASS history error: old-before-fifth-error';;
      raid-history-old-after-fifth-error) marker='PASS history error: old-after-fifth-error';;
      raid-history-old-before-fourth-retry) marker='PASS history error: old-before-fourth-retry';;
      raid-history-old-after-fourth-retry) marker='PASS history error: old-after-fourth-retry';;
      raid-history-old-before-fourth-error) marker='PASS history error: old-before-fourth-error';;
      raid-history-old-after-fourth-error) marker='PASS history error: old-after-fourth-error';;
      raid-history-old-before-third-retry) marker='PASS history error: old-before-third-retry';;
      raid-history-old-after-third-retry) marker='PASS history error: old-after-third-retry';;
      raid-history-old-before-third-error) marker='PASS history error: old-before-third-error';;
      raid-history-old-after-third-error) marker='PASS history error: old-after-third-error';;
      raid-history-old-before-final-retry) marker='PASS history error: old-before-final-retry';;
      raid-history-old-after-final-retry) marker='PASS history error: old-after-final-retry';;
      raid-history-old-before-second-error) marker='PASS history error: old-before-second-error';;
      raid-history-old-after-second-error) marker='PASS history error: old-after-second-error';;
      raid-history-old-before-retry) marker='PASS history error: old-before-retry';;
      raid-history-old-after-retry) marker='PASS history error: old-after-retry';;
      raid-history-old-before-error) marker='PASS history error: old-first';;
      raid-history-old-after-error) marker='PASS history error: new-first';;
      raid-history-old-first) marker='PASS overlapping history: old-first';;
      raid-history-new-first) marker='PASS overlapping history: new-first';;
      raid-defense-restart) marker='PASS raid defense tie restart: first=delivery';;
      raid-defense-crash) marker='PASS raid defense tie crash: first=delivery';;
      raid-after-commit) marker='PASS raid defense tie after-commit: first=delivery';;
      transfers) marker='PASS Chrome -> Kontur:';;
      equipment) marker='PASS support installments:' ;;
      raid) marker='PASS system raid' ;;
      equipment-lot) marker='PASS equipment lot completion:' ;;
      unsold-equipment) marker='PASS unsold completion:' ;;
      unsold-variations) marker='PASS variant mixed complete' ;;
      equipment-relot) marker='PASS relot completion:' ;;
      equipment-buyer-default) marker='PASS funded default completion:' ;;
      bids) marker='PASS AU sale and inherited debt:'; flag=--bids-copy ;;
      recovery) marker='PASS AT-78 COMPLETE:'; flag=--recovery-copy ;;
    esac
    log="$state/$suite.log"
    ECONOMY_SUITE="$suite" runuser -u cyber-mvp --preserve-environment -- /usr/local/bin/node scripts/wave1-smoke.mjs "$flag" 2>>"$log" |
      while IFS= read -r line; do
        case "$line" in
          'QA_TWO_TABS '*) printf '%s\n' "$line" ;;
          *) printf '%s\n' "$line" >>"$log" ;;
        esac
      done || { tail -15 "$log"; exit 1; }
    grep -Fq "$marker" "$log"
    if [[ "$suite" == raid-shared-quota || "$suite" == game-backdoor* ]]; then grep -F "$marker" "$log"; fi
    if grep -q '^GAP' "$log"; then grep '^GAP' "$log"; exit 1; fi
    printf '%s: %s checks passed\n' "$suite" "$(grep -c '^PASS' "$log")"
  done
  echo "Evidence: $state"
  exit 0
fi
publish_verified(){
  if [[ -f sql/024_raid_rewards.sql ]]; then
    runuser -u postgres -- psql -XAt -v ON_ERROR_STOP=1 -d "$db" -c 'SELECT win_target,win_level FROM wave1_training_events LIMIT 0' >/dev/null
  fi
  if [[ -f sql/019_voluntary_sale.sql ]]; then
    if [[ -f sql/023_transfer_receipts.sql ]]; then
      runuser -u postgres -- psql -XAt -v ON_ERROR_STOP=1 -d "$db" -c 'SELECT transfer_result FROM wave1_training_receipts LIMIT 0' >/dev/null
    fi
    # This historical publisher switches code only. Check the required production schema first.
    if [[ -f sql/022_raid_defense.sql ]]; then
      runuser -u postgres -- psql -XAt -v ON_ERROR_STOP=1 -d "$db" -c 'SELECT outcome FROM wave1_defense_ops LIMIT 0; SELECT session_key FROM wave1_detected_sessions LIMIT 0;' >/dev/null
    fi
    runuser -u postgres -- psql -XAt -v ON_ERROR_STOP=1 -d "$db" -c 'SELECT accepted_by FROM wave1_sale_proposals LIMIT 0; SELECT total_paused_ms FROM wave1_sale_clock LIMIT 0;' >/dev/null
    if [[ -f sql/020_sale_settlement.sql ]]; then
      runuser -u postgres -- psql -XAt -v ON_ERROR_STOP=1 -d "$db" -c 'SELECT amount FROM wave1_node_arrears LIMIT 0; SELECT due_ms FROM wave1_due_sale_debts LIMIT 0;' >/dev/null
    fi
    if [[ -f sql/021_first_storage_start.sql ]]; then
      [[ "$(runuser -u postgres -- psql -XAt -v ON_ERROR_STOP=1 -d "$db" -c "SELECT is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name='wave1_meter' AND column_name='due_ms'")" == YES ]]
    fi
  fi
  root=/opt/cyber-mvp
  release="$root/releases/$tag"
  test ! -e "$release"
  test "$(readlink -f "$root/current")" = "$base"
  runuser -u cyber-mvp -- /usr/local/bin/node --test > "$state/unit.log"
  tail -8 "$state/unit.log"
  cp -a "$sandbox" "$release"
  printf '%s\n' "$base" > "$state/previous-release"
  export DATABASE_URL="$live_url"
  unset WAVE1_TEST_PG_URL
  rollback(){
    ln -sfn "$base" "$root/$tag.rollback"
    mv -fT "$root/$tag.rollback" "$root/current"
    systemctl restart cyber-mvp
    echo "Restored previous service release"
  }
  trap rollback ERR
  systemctl stop cyber-mvp
  runuser -u postgres -- pg_dump -Fc "$db" > "$state/pre-switch.dump"
  pg_restore -l "$state/pre-switch.dump" > /dev/null
  ln -s "$release" "$root/$tag.next"
  mv -fT "$root/$tag.next" "$root/current"
  systemctl start cyber-mvp
  curl -fsS --retry 12 --retry-connrefused --retry-delay 1 http://127.0.0.1:8080/api/v1/ready
  curl -fsS http://127.0.0.1:8080/api/v1/health | python3 -c 'import json,sys; assert json.load(sys.stdin)["wave1"]'
  curl -fsS http://127.0.0.1:8080/app.js -o "$state/served-app.js"
  cmp "$state/served-app.js" "$release/public/app.js"
  curl -fsS http://127.0.0.1:8080/bid-warning.mjs -o "$state/served-warning.mjs"
  cmp "$state/served-warning.mjs" "$release/public/bid-warning.mjs"
  systemctl is-active --quiet cyber-mvp
  trap - ERR
  printf '%s\n' "PUBLISHED: $release" "BACKUP: $state/pre-switch.dump"
}
if [[ "$mode" == equipment-buyer-default || "$mode" == equipment-relot || "$mode" == unsold-variations || "$mode" == unsold-equipment || "$mode" == equipment-lot || "$mode" == equipment-raid || "$mode" == equipment-verify || "$mode" == equipment-publish ]]; then
  suites=(equipment raid)
  if [[ "$mode" == equipment-buyer-default || "$mode" == equipment-relot || "$mode" == unsold-variations || "$mode" == unsold-equipment || "$mode" == equipment-lot ]]; then suites=("$mode"); elif [[ "$mode" != equipment-raid ]]; then suites+=(funding); fi
  for suite in "${suites[@]}"; do
    flag=--economy-audit-copy
    if [[ "$suite" == funding ]]; then flag=--funding-copy; fi
    log="$state/$suite.log"
    if [[ ${3:-} == two-tabs ]]; then export WAVE1_TWO_TAB_BRIDGE=1; fi
    ECONOMY_SUITE="$suite" runuser -u cyber-mvp --preserve-environment -- /usr/local/bin/node scripts/wave1-smoke.mjs "$flag" 2>>"$log" |
      while IFS= read -r line; do
        case "$line" in
          'QA_TWO_TABS '*) printf '%s\n' "$line" ;;
          *) printf '%s\n' "$line" >>"$log" ;;
        esac
      done || { tail -24 "$log"; exit 1; }
    grep -E '^PASS|^GAP' "$log"
    echo "Evidence: $log"
  done
  if [[ "$mode" == equipment-buyer-default ]]; then
    grep -q '^PASS funded default completion:' "$state/$mode.log"
    exit 0
  fi
  if [[ "$mode" == equipment-relot ]]; then
    grep -q '^PASS relot completion:' "$state/$mode.log"
    exit 0
  fi
  if [[ "$mode" == unsold-variations ]]; then
    for variant in credits-data data-credits mixed; do grep -q "^PASS variant $variant complete" "$state/$mode.log"; done
    exit 0
  fi
  if [[ "$mode" == unsold-equipment ]]; then
    grep -q '^PASS unsold completion:' "$state/unsold-equipment.log"
    exit 0
  fi
  if [[ "$mode" == equipment-lot ]]; then
    grep -q '^PASS equipment lot completion:' "$state/equipment-lot.log"
    exit 0
  fi
  grep -q '^PASS gpu installments:' "$state/equipment.log"
  grep -q '^PASS support installments:' "$state/equipment.log"
  grep -q '^PASS system raid' "$state/raid.log"
  if [[ "$mode" != equipment-raid ]]; then
    grep -q '^PASS storage L3 installments:' "$state/funding.log"
    if [[ "$mode" == equipment-publish ]]; then publish_verified; fi
  fi
  exit 0
fi
if [[ "$mode" == publish ]]; then
  runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -At -d "$qa" -c "SELECT count(*),coalesce(sum(amount-personal),0) FROM wave1_training_events WHERE kind='WIN' AND amount>personal" > "$state/prior-corporate-rewards.log"
  echo "Prior wins with a corporate share (count|credits): $(cat "$state/prior-corporate-rewards.log")"
  log="$state/reward-ledger.log"
  ECONOMY_SUITE=payroll runuser -u cyber-mvp --preserve-environment -- /usr/local/bin/node scripts/wave1-smoke.mjs --economy-audit-copy >"$log" 2>&1 || { tail -30 "$log"; exit 1; }
  grep '^PASS reward ledger:' "$log"
  echo "Evidence: $log"
  log="$state/bankruptcy-catchup.log"
  ECONOMY_SUITE=ledger runuser -u cyber-mvp --preserve-environment -- /usr/local/bin/node scripts/wave1-smoke.mjs --economy-audit-copy >"$log" 2>&1 || { tail -30 "$log"; exit 1; }
  grep '^PASS catch-up' "$log"
  grep -q '^PASS catch-up ledger:' "$log"
  echo "Evidence: $log"
fi
if [[ "$mode" == support-requote || "$mode" == support-shortage || "$mode" == published-shortage || "$mode" == gateway-tie || "$mode" == gateway-matrix || "$mode" == publish ]]; then
  export WAVE1_TWO_TAB_BRIDGE=1
  phases=(requote)
  if [[ "$mode" == support-shortage ]]; then phases=(installed candidate); fi
  if [[ "$mode" == publish || "$mode" == published-shortage || "$mode" == gateway-tie || "$mode" == gateway-matrix ]]; then phases=(release-auto-tie release-auto-topup release release-auto release-auto-shortfall release-auto-50 release-auto-12); fi
  if [[ "$mode" == gateway-tie ]]; then phases=(release-auto-tie release-auto-topup); fi
  if [[ "$mode" == gateway-matrix ]]; then phases=(release-auto-matrix); fi
  for phase in "${phases[@]}"; do
    log="$state/$mode-$phase.log"
    if [[ "$phase" == requote ]]; then log="$state/support-requote.log"; fi
    if [[ "$phase" == candidate ]]; then install -m 640 -g cyber-mvp qa-wave1-candidate.mjs "$sandbox/src/wave1.mjs"; fi
    SUPPORT_TEST_PHASE="$phase" runuser -u cyber-mvp --preserve-environment -- /usr/local/bin/node scripts/wave1-smoke.mjs --support-requote-copy 2>>"$log" |
      while IFS= read -r line; do
        case "$line" in
          'QA_TWO_TABS '*) printf '%s\n' "$line" ;;
          *) printf '%s\n' "$line" >>"$log" ;;
        esac
      done || { tail -25 "$log"; exit 1; }
    events=(theft upkeep)
    if [[ "$phase" == release ]]; then events+=(combined restocked day24 day48); fi
    if [[ "$phase" == release ]]; then grep -q "^PASS gateway restart manual:" "$log"; fi
    if [[ "$phase" == release-auto ]]; then events=(combined); grep -q "^PASS gateway restart auto:" "$log"; fi
    if [[ "$phase" == release-auto-shortfall ]]; then events=(combined); grep -q "^PASS gateway restart auto-shortfall:" "$log"; grep -q "^PASS gateway repeat recovery:" "$log"; fi
    if [[ "$phase" == release-auto-50 ]]; then events=(combined); grep -q "^PASS gateway repeat 50:" "$log"; grep -q "^PASS gateway threshold recovery:" "$log"; fi
    if [[ "$phase" == release-auto-12 ]]; then events=(combined); grep -q "^PASS gateway repeat 12:" "$log"; fi
    if [[ "$phase" == release-auto-topup ]]; then events=(combined); grep -q "^PASS gateway late top-up:" "$log"; fi
    if [[ "$phase" == release-auto-tie ]]; then events=(combined); grep -q "^PASS gateway exact tie:" "$log"; grep -q "^PASS gateway post-tie recovery:" "$log"; fi
    if [[ "$phase" == release-auto-matrix ]]; then events=(combined); grep -q "^PASS recovery matrix complete:" "$log"; fi
    for event in "${events[@]}"; do grep -q "^PASS support $phase $event:" "$log"; done
    grep '^PASS ' "$log"
    echo "Evidence: $log"
  done
  if [[ "$mode" != publish ]]; then exit 0; fi
fi
if [[ "$mode" == economy-audit ]]; then
  failed=0
  for suite in requests transfers payroll ledger; do
    log="$state/economy-$suite.log"
    if ! ECONOMY_SUITE="$suite" runuser -u cyber-mvp --preserve-environment -- /usr/local/bin/node scripts/wave1-smoke.mjs --economy-audit-copy >"$log" 2>&1; then
      tail -18 "$log"
      failed=1
    fi
    grep -E '^PASS|^OBS|^FINDING' "$log" || true
    echo "Evidence: $log"
  done
  exit "$failed"
fi
if [[ "$mode" == kit-decisions || "$mode" == kit-lower || "$mode" == kit-boundaries || "$mode" == publish ]]; then
  case "$mode" in
    kit-boundaries) phases=(boundaries-prepare boundaries-resume) ;;
    kit-lower) phases=(lower-prepare lower-resume) ;;
    kit-decisions) phases=(decision-prepare decision-resume) ;;
    publish) phases=(lower-prepare lower-resume decision-prepare decision-resume) ;;
  esac
  export WAVE1_TWO_TAB_BRIDGE=1
  for phase in "${phases[@]}"; do
    log="$state/$phase.log"
    KIT_RESTART_PHASE="$phase" runuser -u cyber-mvp --preserve-environment -- /usr/local/bin/node scripts/wave1-smoke.mjs --kit-restart-copy 2>>"$log" |
      while IFS= read -r line; do
        case "$line" in
          'QA_TWO_TABS '*) printf '%s\n' "$line" ;;
          *) printf '%s\n' "$line" >>"$log" ;;
        esac
      done || { tail -25 "$log"; exit 1; }
    grep -q "^PASS $phase " "$log"
    grep -q '^SIGTERM: shutting down' "$log"
    grep -E '^PASS|^OBS|^SIGTERM' "$log"
    echo "Evidence: $log"
  done
  if [[ "$mode" != publish ]]; then exit 0; fi
fi
if [[ "$mode" == kit-restart ]]; then
  for phase in prepare resume stopped; do
    KIT_RESTART_PHASE="$phase" runuser -u cyber-mvp --preserve-environment -- /usr/local/bin/node scripts/wave1-smoke.mjs --kit-restart-copy >"$state/kit-$phase.log" 2>&1 || {
      tail -25 "$state/kit-$phase.log"
      exit 1
    }
    grep -E '^PASS|^SIGTERM' "$state/kit-$phase.log"
    grep -q "^PASS kit restart $phase " "$state/kit-$phase.log"
    grep -q '^SIGTERM: shutting down' "$state/kit-$phase.log"
  done
  echo "Evidence: $state/kit-{prepare,resume,stopped}.log"
  exit 0
fi
if [[ "$mode" == cascade ]]; then
  runuser -u cyber-mvp --preserve-environment -- /usr/local/bin/node scripts/wave1-smoke.mjs --cascade-copy >"$state/cascade.log" 2>&1 || {
    grep -E '^PASS|AssertionError|Expected|actual:|expected:|^Error:|^error:' "$state/cascade.log" | tail -18
    exit 1
  }
  grep '^PASS' "$state/cascade.log"
  echo "Evidence: $state/cascade.log"
  exit 0
fi
runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -d "$qa" <sql/018_kit_saving.sql >"$state/migration-copy.log"
runuser -u cyber-mvp --preserve-environment -- /usr/local/bin/node scripts/wave1-smoke.mjs --recovery-copy >"$state/acceptance.log" 2>&1 || {
  grep -E '^PASS|AssertionError|Expected|actual:|expected:|^Error:|^error:' "$state/acceptance.log" | tail -15
  exit 1
}
if [[ ${3:-} == two-tabs ]]; then export WAVE1_TWO_TAB_BRIDGE=1; fi
for suite in kit-saving funded-lot funding upgrade storage support bids; do
runuser -u cyber-mvp --preserve-environment -- /usr/local/bin/node scripts/wave1-smoke.mjs "--${suite}-copy" 2>>"$state/acceptance.log" |
  while IFS= read -r line; do
    case "$line" in
      'QA_TWO_TABS '*) printf '%s\n' "$line" ;;
      *) printf '%s\n' "$line" >>"$state/acceptance.log" ;;
    esac
  done || {
  grep -E '^PASS|AssertionError|Expected|actual:|expected:|^Error:|^error:' "$state/acceptance.log" | tail -15
  exit 1
}
done
runuser -u cyber-mvp --preserve-environment -- /usr/local/bin/node scripts/wave1-smoke.mjs --cascade-copy >>"$state/acceptance.log" 2>&1 || {
  grep -E '^PASS|AssertionError|Expected|actual:|expected:|^Error:|^error:' "$state/acceptance.log" | tail -18
  exit 1
}
for check in 'undelivered repriced' 'undelivered sold' 'undelivered unsold' 'dropped bid response' 'lost receipt after close' 'lost receipt after outbid' 'same lot repriced' 'same lot sold' 'no-bid result' 'same lot ceiling'; do
  grep -q "^PASS $check:" "$state/acceptance.log"
done
grep -q '^PASS reconfirm outbid:' "$state/acceptance.log"
grep -q '^PASS reconfirm upkeep:' "$state/acceptance.log"
grep -q '^PASS bid warning vs settlement:' "$state/acceptance.log"
grep '^PASS' "$state/acceptance.log"
printf '%s\n' "Evidence: $state/acceptance.log"

if [[ "$mode" == publish ]]; then
  for goal in 1800 1920 early; do
    grep -q "^PASS kit saving $goal:" "$state/acceptance.log"
  done
  for loss in 20 40; do
    grep -q "^PASS purchase budget $loss:" "$state/acceptance.log"
  done
  for cash in 1085 1086; do
    grep -q "^PASS support $cash:" "$state/acceptance.log"
    grep -q "^PASS support dialog $cash:" "$state/acceptance.log"
  done
  for scenario in full reserved disconnect; do
    grep -q "^PASS storage forecast $scenario:" "$state/acceptance.log"
    grep -q "^PASS storage card $scenario:" "$state/acceptance.log"
  done
  for count in 1 2; do
    grep -q "^PASS upgrade preview fleet $count:" "$state/acceptance.log"
    grep -q "^PASS upgrade card fleet $count:" "$state/acceptance.log"
  done
  grep -q '^PASS upgrade hourly comparison:' "$state/acceptance.log"
  grep -q '^PASS storage L3 installments:' "$state/acceptance.log"
  grep -q '^PASS storage L3 browser:' "$state/acceptance.log"
  grep -q '^PASS storage funding partial:' "$state/acceptance.log"
  grep -q '^PASS storage funding browser:' "$state/acceptance.log"
  grep -q '^PASS storage funding complete:' "$state/acceptance.log"
  for check in locked handover browser completion unsold; do
    grep -q "^PASS funded lot $check:" "$state/acceptance.log"
  done
  grep -q '^PASS repriced tabs keep amount:' "$state/acceptance.log"
  grep -q '^PASS repriced tabs replace amount:' "$state/acceptance.log"
  grep -q '^PASS two browser tabs:' "$state/acceptance.log"
  grep -q '^PASS concurrent first acceptance:' "$state/acceptance.log"
  grep -q '^PASS AU sale and inherited debt:' "$state/acceptance.log"
  grep -q '^PASS AU outbid and concurrent bids:' "$state/acceptance.log"
  grep -q '^PASS AT-78 COMPLETE:' "$state/acceptance.log"
  grep -q '^PASS AT-78 simultaneous HTTP pay first; loser=CASE_CLOSED lots=0 payments=1' "$state/acceptance.log"
  grep -q '^PASS AT-78 simultaneous HTTP publish first; loser=ASSETS_LOCKED lots=1 payments=0' "$state/acceptance.log"
  publish_verified
fi
