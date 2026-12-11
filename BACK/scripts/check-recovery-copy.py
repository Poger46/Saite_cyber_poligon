"""Run recovery acceptance on a disposable restore on the game server."""
import argparse
import getpass
import hashlib
import io
import json
import os
import re
import socketserver
import subprocess
import threading
from urllib.parse import urlparse
from pathlib import Path
import secrets
import tarfile

import paramiko


def run_two_tabs(transport, back, job):
    # Expose only this disposable game listener, only on the controller's loopback.
    target = urlparse(job["origin"])
    if target.scheme != "http" or target.hostname != "127.0.0.1" or not target.port or target.port < 1024:
        raise ValueError("Invalid QA loopback address")

    class Forward(socketserver.BaseRequestHandler):
        def handle(self):
            with transport.open_channel("direct-tcpip", ("127.0.0.1", target.port), self.client_address) as remote:
                def upload():
                    try:
                        while chunk := self.request.recv(65536):
                            remote.sendall(chunk)
                    except (EOFError, OSError):
                        pass
                    finally:
                        remote.shutdown_write()

                threading.Thread(target=upload, daemon=True).start()
                try:
                    while chunk := remote.recv(65536):
                        self.request.sendall(chunk)
                except (EOFError, OSError):
                    pass

    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), Forward) as proxy:
        proxy.daemon_threads = True
        threading.Thread(target=proxy.serve_forever, daemon=True).start()
        try:
            job["origin"] = f"http://127.0.0.1:{proxy.server_address[1]}"
            run = subprocess.run(["node", str(back / "scripts/wave1-two-tabs.mjs")],
                                 input=json.dumps(job), capture_output=True, encoding='utf-8', errors='replace', timeout=85)
            if run.returncode:
                details = run.stderr.replace(job["token"], "[redacted]")
                if job.get("change"):
                    details = details.replace(job["change"]["token"], "[redacted]")
                raise RuntimeError(details[-2500:])
            return json.loads(run.stdout)
        finally:
            proxy.shutdown()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--known-hosts", type=Path, required=True)
    parser.add_argument("--host", required=True)
    parser.add_argument("--user", required=True)
    parser.add_argument("--release-check", action="store_true", help="Exercise the full local runtime and frontend on a restored copy")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--gateway-discovery-only", action="store_true", help="Verify paid gateway discovery and two independent maps on a restore")
    mode.add_argument("--map-visibility-only", action="store_true", help="Check own and discovered topology, temporary access and map raid")
    mode.add_argument("--raid-rewards-only", action="store_true", help="Verify per-gateway payouts, map raid and training raid on independent restores")
    mode.add_argument("--raid-memory-only", action="store_true", help="Verify a map raid and approval of the applicant's memory upgrade on one restore")
    mode.add_argument("--raid-transfer-boundaries", action="store_true", help="Verify session expiry and warehouse sale during a transfer on separate restores")
    mode.add_argument("--game-backdoor", action="store_true", help="Verify support slots and game gateway sessions on a restore")
    mode.add_argument("--raid-release-only", action="store_true", help="Check gateway ownership, slots, power and browser actions")
    mode.add_argument("--raid-shared-quota", action="store_true", help="Verify concurrent transfer reservations against one victim on a restore")
    parser.add_argument("--history-pair", choices=("fifth-error", "fourth-retry", "fourth-error", "third-retry", "third-error", "final-retry", "second-error", "retry", "error"),
                        help="Run just the before/after receipt history scenarios of the gateway suite")
    mode.add_argument("--sale-proposals-only", action="store_true", help="Verify proposal migration, creation, concurrency, withdrawal and expiry on a restore")
    mode.add_argument("--transfer-regression", choices=("installed", "candidate"),
                      help="Run the same equipment and auction suites on independent restores before or after refactoring node transfer")
    parser.add_argument("--transfer-snapshot", help="Reuse the before.dump of a named transfer regression run")
    mode.add_argument("--equipment-buyer-default-only", action="store_true", help="Verify funded equipment resale after the winner defaults on inherited upkeep")
    mode.add_argument("--equipment-relot-only", action="store_true", help="Verify cumulative funding across an unsold lot and a later sale on a fresh restore")
    mode.add_argument("--unsold-variations-only", action="store_true", help="Check no-bid equipment lots, funding shortages and two-tab confirmations")
    mode.add_argument("--unsold-equipment-only", action="store_true", help="Verify owner recovery and funded L3 upgrades after a no-bid auction")
    mode.add_argument("--equipment-lot-only", action="store_true", help="Verify funded GPU and support handover on a restore of the running release")
    mode.add_argument("--verify-equipment", action="store_true", help="Test candidate equipment installments on a restore")
    mode.add_argument("--publish-equipment-if-passed", action="store_true", help="Publish the equipment candidate after its restored-copy and browser checks")
    mode.add_argument("--equipment-raid-only", action="store_true", help="Audit equipment funding, upkeep and the training raid on the installed release")
    mode.add_argument("--gateway-matrix-only", action="store_true", help="Exercise recovery choices from the same restored post-invoice state")
    mode.add_argument("--gateway-tie-only", action="store_true", help="Compare a gateway sale just before and exactly at the support bill on a restored release")
    mode.add_argument("--published-shortage-only", action="store_true", help="Verify exact shortages on a restore of the running release without replacing application code")
    mode.add_argument("--support-shortage-only", action="store_true", help="Compare installed and candidate insufficient-resource messages on a restore")
    mode.add_argument("--support-requote-only", action="store_true", help="Verify changed support forecasts in the browser on the installed release")
    mode.add_argument("--economy-audit-only", action="store_true", help="Audit corporate budgets, transfers and 90 days of server billing on a copy")
    mode.add_argument("--kit-boundaries-only", action="store_true", help="Check gateway balance boundaries and command retries across a restart")
    mode.add_argument("--kit-lower-only", action="store_true", help="Test lowering a covered savings goal on an isolated copy")
    mode.add_argument("--kit-decisions-only", action="store_true", help="Check changed and disabled targets across a restart on a copy")
    mode.add_argument("--kit-restart-only", action="store_true", help="Restart only the isolated copy and test persisted gateway saving")
    mode.add_argument("--cascade-only", action="store_true", help="Test simultaneous wins against the installed release on an isolated database copy")
    mode.add_argument("--publish-if-passed", action="store_true", help="Switch the game service only after the restored-copy acceptance passes")
    parser.add_argument("--two-tabs", action="store_true", help="Drive the QA copy through SSH with two local Playwright tabs")
    args = parser.parse_args()
    if args.history_pair and not args.gateway_discovery_only:
        parser.error("--history-pair requires --gateway-discovery-only")
    if args.transfer_snapshot and (not args.transfer_regression or not re.fullmatch(r"recovery_[0-9a-f]{12}", args.transfer_snapshot)):
        parser.error("--transfer-snapshot requires a transfer regression and a recovery run ID")
    if args.two_tabs and (args.cascade_only or args.kit_restart_only or not os.environ.get("WAVE1_BROWSER_DRIVER")):
        parser.error("--two-tabs requires WAVE1_BROWSER_DRIVER and a regular acceptance run")
    if (args.verify_equipment or args.publish_equipment_if_passed or args.gateway_matrix_only or args.gateway_tie_only or args.published_shortage_only or args.support_shortage_only or args.support_requote_only or args.kit_lower_only or args.kit_decisions_only or args.publish_if_passed) and not args.two_tabs:
        parser.error("decision checks and publication require --two-tabs for the owner controls")
    back = Path(__file__).resolve().parents[1]
    files = ["scripts/wave1-kit-lower.mjs", "scripts/wave1-kit-restart-cases.mjs", "scripts/wave1-kit-decisions.mjs", "sql/018_kit_saving.sql", "scripts/wave1-kit-saving-cases.mjs", "src/server.mjs", "src/wave1.mjs", "src/recovery.mjs", "scripts/wave1-bid-cases.mjs",
             "scripts/wave1-two-tabs.mjs", "scripts/wave1-support-cases.mjs", "scripts/wave1-smoke.mjs", "scripts/copy-browser.mjs"]
    artifacts = {name: back / name for name in files}
    artifacts["scripts/wave1-funded-lot-cases.mjs"] = back / "scripts/wave1-funded-lot-cases.mjs"
    for name in ("src/storage-funding.mjs", "src/auction-publication.mjs", "src/auction-bids.mjs",
                 "sql/017_storage_funding.sql", "scripts/wave1-storage-funding-cases.mjs"):
        artifacts[name] = back / name
    for name in ("scripts/wave1-storage-upgrade-cases.mjs", "test/storage-upgrade-preview.test.mjs"):
        artifacts[name] = back / name
    for name in ("src/wave1-training.mjs", "scripts/wave1-storage-forecast-cases.mjs", "test/storage-forecast.test.mjs"):
        artifacts[name] = back / name
    artifacts["public/app.js"] = back.parent / "FRONT/app.js"
    artifacts["public/bid-warning.mjs"] = back.parent / "FRONT/bid-warning.mjs"
    if args.cascade_only:
        artifacts = {name: back / name for name in ("scripts/wave1-cascade-cases.mjs", "scripts/wave1-smoke.mjs")}
    operation = "cascade" if args.cascade_only else ("publish" if args.publish_if_passed else "verify")
    if args.kit_restart_only:
        operation = "kit-restart"
        artifacts = {name: back / name for name in ("scripts/wave1-smoke.mjs", "scripts/wave1-kit-saving-cases.mjs",
                                                  "scripts/wave1-kit-restart-cases.mjs")}
    if args.kit_decisions_only:
        operation = "kit-decisions"
        artifacts = {name: back / name for name in ("scripts/wave1-smoke.mjs", "scripts/wave1-kit-saving-cases.mjs",
                                                  "scripts/wave1-kit-restart-cases.mjs", "scripts/wave1-kit-decisions.mjs")}
    if args.kit_lower_only:
        operation = "kit-lower"
        artifacts = {name: back / name for name in ("scripts/wave1-smoke.mjs", "scripts/wave1-kit-saving-cases.mjs",
                                                  "scripts/wave1-kit-restart-cases.mjs", "scripts/wave1-kit-lower.mjs")}
    if args.kit_boundaries_only:
        operation = "kit-boundaries"
        artifacts = {name: back / name for name in ("scripts/wave1-smoke.mjs", "scripts/wave1-kit-saving-cases.mjs",
                                                  "scripts/wave1-kit-restart-cases.mjs", "scripts/wave1-kit-boundaries.mjs")}
    if args.support_requote_only or args.support_shortage_only or args.published_shortage_only or args.gateway_tie_only or args.gateway_matrix_only:
        operation = "support-shortage" if args.support_shortage_only else "support-requote"
        artifacts = {name: back / name for name in ("scripts/wave1-smoke.mjs", "scripts/wave1-support-requote.mjs", "scripts/wave1-gateway-restart-cases.mjs")}
        if args.gateway_matrix_only:
            operation = "gateway-matrix"
            artifacts["scripts/wave1-recovery-matrix.mjs"] = back / "scripts/wave1-recovery-matrix.mjs"
        if args.gateway_tie_only:
            operation = "gateway-tie"
        if args.published_shortage_only:
            operation = "published-shortage"
        if args.support_shortage_only:
            artifacts["qa-wave1-candidate.mjs"] = back / "src/wave1.mjs"
    if args.economy_audit_only:
        operation = "economy-audit"
        artifacts = {name: back / name for name in ("scripts/wave1-smoke.mjs", "scripts/wave1-economy-audit.mjs",
                                                  "scripts/wave1-company-data.mjs", "scripts/wave1-mixed.mjs", "scripts/wave1-test-actions.mjs")}
    if args.publish_if_passed:
        artifacts = {name: back / name for name in ("src/wave1.mjs", "scripts/wave1-smoke.mjs",
                                                    "scripts/wave1-support-requote.mjs", "scripts/wave1-gateway-restart-cases.mjs")}
    if args.equipment_raid_only or args.verify_equipment or args.publish_equipment_if_passed:
        operation = "equipment-raid"
        artifacts = {name: back / name for name in ("scripts/wave1-smoke.mjs", "scripts/wave1-equipment-raid.mjs", "scripts/wave1-test-actions.mjs")}
    if args.verify_equipment or args.publish_equipment_if_passed:
        operation = "equipment-publish" if args.publish_equipment_if_passed else "equipment-verify"
        for name in ("src/recovery.mjs", "src/wave1.mjs", "src/server.mjs", "src/storage-funding.mjs",
                     "scripts/copy-browser.mjs", "scripts/wave1-two-tabs.mjs", "scripts/wave1-storage-funding-cases.mjs",
                     "test/storage-upgrade-preview.test.mjs"):
            artifacts[name] = back / name
        artifacts["public/app.js"] = back.parent / "FRONT/app.js"
    if args.equipment_lot_only or args.unsold_equipment_only or args.unsold_variations_only or args.equipment_relot_only or args.equipment_buyer_default_only:
        if not args.two_tabs:
            parser.error("Equipment lot checks require --two-tabs to verify player controls")
        operation = "unsold-equipment" if args.unsold_equipment_only else "equipment-lot"
        if args.unsold_variations_only:
            operation = "unsold-variations"
        if args.equipment_relot_only:
            operation = "equipment-relot"
        artifacts = {name: back / name for name in ("scripts/wave1-smoke.mjs", "scripts/wave1-equipment-lot.mjs")}
        if args.equipment_buyer_default_only:
            operation = "equipment-buyer-default"
            artifacts["scripts/wave1-funded-default.mjs"] = back / "scripts/wave1-funded-default.mjs"
    if args.transfer_regression or args.gateway_discovery_only or args.map_visibility_only or args.raid_rewards_only or args.raid_memory_only or args.raid_transfer_boundaries or args.raid_shared_quota or args.game_backdoor or args.raid_release_only:
        if not args.two_tabs and not (args.raid_shared_quota or args.game_backdoor):
            parser.error("Transfer regression needs --two-tabs for browser confirmations")
        operation = "transfer-regression" if args.transfer_regression else "gateway-discovery"
        artifacts = {path.relative_to(back).as_posix(): path for path in (back / "scripts").glob("*.mjs")}
        if args.transfer_regression == "candidate" or operation == "gateway-discovery":
            for name in ("src/auction-bids.mjs","src/node-transfer.mjs","src/node-sale.mjs","src/server.mjs",
                         "src/auction-publication.mjs","src/wave1.mjs","config/mvp-economy-r5.json","sql/019_voluntary_sale.sql"):
                artifacts[name] = back / name
            artifacts["public/app.js"] = back.parent / "FRONT/app.js"
    if args.sale_proposals_only:
        if not args.two_tabs:
            parser.error("Proposal acceptance requires --two-tabs for the seller controls")
        operation = "sale-proposals"
        names = ("src/server.mjs","src/wave1.mjs","src/auction-publication.mjs","src/auction-bids.mjs",
                 "src/node-transfer.mjs","src/node-sale.mjs","config/mvp-economy-r5.json","sql/019_voluntary_sale.sql",
                 "scripts/wave1-smoke.mjs","scripts/wave1-sale-proposals.mjs","scripts/copy-browser.mjs","scripts/wave1-two-tabs.mjs")
        artifacts = {name: back / name for name in names}
        artifacts["public/app.js"] = back.parent / "FRONT/app.js"
    if back / "src/wave1.mjs" in artifacts.values():
        for name in ("segment.html", "segment.mjs", "segment.css"):
            artifacts["public/" + name] = back.parent / "FRONT" / name
        for name in ("src/topology.mjs", "src/wave1-training.mjs", "src/storage-lots.mjs", "src/raid-defense.mjs", "src/migrate.mjs", "sql/022_raid_defense.sql", "sql/023_transfer_receipts.sql", "sql/024_raid_rewards.sql", "sql/025_game_backdoors.sql"):
            artifacts[name] = back / name
        for name in ("src/node-sale.mjs","src/replacement-storage.mjs","src/auction-publication.mjs","src/recovery.mjs","sql/019_voluntary_sale.sql","sql/020_sale_settlement.sql","sql/021_first_storage_start.sql","config/mvp-economy-r5.json"):
            artifacts[name] = back / name
    if "src/auction-bids.mjs" in artifacts:
        artifacts["src/node-transfer.mjs"] = back / "src/node-transfer.mjs"
    if args.release_check:
        # Both endpoints serve the current UI in release verification. The historical
        # "installed" phase expected the generic error from the pre-shortage build.
        if operation=="support-shortage":
            operation="published-shortage"
        if operation not in {"sale-proposals","gateway-discovery","transfer-regression","economy-audit","verify",
                             "published-shortage","gateway-matrix","kit-boundaries","kit-decisions"}:
            parser.error("--release-check requires a copy-only suite")
        for folder in ("src","sql","config","scripts","test"):
            for path in (back / folder).rglob("*"):
                if path.is_file() and path.suffix in {".mjs",".js",".sql",".json"}:
                    artifacts[path.relative_to(back).as_posix()]=path
        for path in (back.parent / "FRONT").rglob("*"):
            if path.is_file():
                artifacts["public/"+path.relative_to(back.parent / "FRONT").as_posix()]=path
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w:gz") as bundle:
        for name, path in artifacts.items():
            data = path.read_bytes().replace(b"\r\n", b"\n").replace(b"../../FRONT", b"../public")
            entry = tarfile.TarInfo(name)
            entry.size = len(data)
            bundle.addfile(entry, io.BytesIO(data))
    helper = (back / "scripts/check-recovery-copy.sh").read_bytes().replace(b"\r\n", b"\n")
    tag = "recovery_" + secrets.token_hex(6)
    password = getpass.getpass("SSH: ")
    with paramiko.SSHClient() as ssh:
        ssh.load_host_keys(str(args.known_hosts))
        ssh.connect(args.host, username=args.user, password=password, look_for_keys=False, allow_agent=False, timeout=15)
        with ssh.open_sftp() as sftp:
            home = sftp.normalize(".")
            uploaded = []
            checks = []
            try:
                for ext, blob in [(".tgz", archive.getvalue()), (".sh", helper)]:
                    path = home + "/" + tag + ext
                    with sftp.open(path, "wx") as f:
                        f.write(blob)
                    uploaded.append(path)
                    checks.append("echo '" + hashlib.sha256(blob).hexdigest() + "  " + path + "' | sha256sum --quiet -c -")
                command = " && ".join(checks + ["sudo -k -S -p '' -- /bin/bash " + uploaded[-1] + " " + tag + " " + operation + (" two-tabs" if args.two_tabs else "")])
                if args.transfer_snapshot:
                    command += " " + args.transfer_snapshot
                if args.history_pair:
                    command += " " + args.history_pair
                if args.raid_rewards_only:
                    command += " raid-rewards"
                if args.raid_memory_only:
                    command += " map-raid-memory"
                if args.raid_transfer_boundaries:
                    command += " raid-transfer-boundaries"
                if args.game_backdoor:
                    command += (" " if args.two_tabs else " api ") + "game-backdoor"
                if args.raid_release_only:
                    command += " raid-release"
                if args.map_visibility_only:
                    command += " map-visibility"
                if args.raid_shared_quota:
                    command += (" " if args.two_tabs else " api ") + "raid-shared-quota"
                stdin, stdout, stderr = ssh.exec_command(command, timeout=300)
                stdin.write(password + "\n")
                stdin.flush()
                if not args.two_tabs:
                    stdin.channel.shutdown_write()
                for raw in stdout.channel.makefile("rb"):
                    line = raw.decode(errors="replace")
                    if line.startswith("QA_TWO_TABS ") and args.two_tabs:
                        result = run_two_tabs(ssh.get_transport(), back, json.loads(line[len("QA_TWO_TABS "):]))
                        stdin.write(json.dumps(result) + "\n")
                        stdin.flush()
                    else:
                        print(line, end="", flush=True)
                errors = stderr.read().decode(errors="replace")
                if errors:
                    print(errors.replace(password, "[redacted]"))
                return stdout.channel.recv_exit_status()
            finally:
                for path in uploaded:
                    sftp.remove(path)


if __name__ == "__main__":
    raise SystemExit(main())
