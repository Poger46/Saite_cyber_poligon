"""Run recovery acceptance on a disposable restore on the game server."""
import argparse
import getpass
import hashlib
import io
from pathlib import Path
import secrets
import tarfile

import paramiko


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--known-hosts", type=Path, required=True)
    parser.add_argument("--host", required=True)
    parser.add_argument("--user", required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--cascade-only", action="store_true", help="Test simultaneous wins against the installed release on an isolated database copy")
    mode.add_argument("--publish-if-passed", action="store_true", help="Switch the game service only after the restored-copy acceptance passes")
    args = parser.parse_args()
    back = Path(__file__).resolve().parents[1]
    files = ["src/payroll.mjs", "src/auction-bids.mjs", "src/recovery.mjs", "src/wave1.mjs", "src/storage-lots.mjs",
             "src/server.mjs", "src/wave1-training.mjs", "src/migrate.mjs",
             "sql/016_auction_bids.sql", "scripts/wave1-bid-cases.mjs", "sql/014_gateway_recovery.sql", "sql/015_auction_publication.sql", "src/auction-publication.mjs", "scripts/wave1-smoke.mjs",
             "scripts/wave1-recovery-cases.mjs"]
    artifacts = {name: back / name for name in files}
    artifacts["public/app.js"] = back.parent / "FRONT/app.js"
    if args.cascade_only:
        artifacts = {name: back / name for name in ("scripts/wave1-cascade-cases.mjs", "scripts/wave1-smoke.mjs")}
    operation = "cascade" if args.cascade_only else ("publish" if args.publish_if_passed else "verify")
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
                command = " && ".join(checks + ["sudo -k -S -p '' -- /bin/bash " + uploaded[-1] + " " + tag + " " + operation])
                stdin, stdout, stderr = ssh.exec_command(command, timeout=300)
                stdin.write(password + "\n")
                stdin.flush()
                stdin.channel.shutdown_write()
                print(stdout.read().decode(errors="replace"), end="")
                errors = stderr.read().decode(errors="replace")
                if errors:
                    print(errors.replace(password, "[redacted]"))
                return stdout.channel.recv_exit_status()
            finally:
                for path in uploaded:
                    sftp.remove(path)


if __name__ == "__main__":
    raise SystemExit(main())
