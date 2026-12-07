#!/usr/bin/env python3
"""aside_repl.py — run one `aside repl` script and keep the files it saves.

A one-shot `aside repl` deletes its session directory when the script ends and refuses
paths outside it, so a screenshot saved there is gone before the shell can copy it.
The bytes leave through stdout instead: this wrapper prepends

    saveArtifact(name, data)   // data: Buffer/Uint8Array, or a string saved as UTF-8

to the script. It prints one line behind a per-run random marker (name, byte count,
base64). The wrapper decodes each such line into --out/<name>, prints
`SAVED=<path> bytes=<n>` in its place, and passes every other line through, so image
data never reaches the caller. Page content cannot forge an artifact: it never sees
the marker.

Ported to Python from gstack's bin/gstack-aside-repl (github.com/garrytan/gstack, MIT).

Usage: aside_repl.py --out <dir> [--aside <path>] [--] '<script>'
Exit:  aside's exit code; 1 when an artifact cannot be saved; 2 on usage; 127 no aside.
"""
import base64
import json
import os
import re
import secrets
import shutil
import subprocess
import sys

TIMEOUT_S = 150
NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


def main(argv):
    out, aside, script = "", None, None
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--out":
            out = argv[i + 1] if i + 1 < len(argv) else ""; i += 2; continue
        if a == "--aside":
            aside = argv[i + 1] if i + 1 < len(argv) else None; i += 2; continue
        if a == "--":
            script = " ".join(argv[i + 1:]); break
        script = a if script is None else script + " " + a
        i += 1
    if not out or not script:
        print("usage: aside_repl.py --out <dir> [--aside <path>] [--] '<script>'  "
              "(save files in the script with saveArtifact(name, data))", file=sys.stderr)
        return 2

    aside = aside or shutil.which("aside") or (os.path.expanduser("~/.local/bin/aside")
                                               if os.access(os.path.expanduser("~/.local/bin/aside"), os.X_OK) else None)
    if not aside:
        print("aside_repl: aside CLI not found on PATH or at ~/.local/bin/aside", file=sys.stderr)
        return 127

    marker = "TENX_ARTIFACT_" + secrets.token_hex(12)
    prelude = (
        "const saveArtifact = (name, data) => { if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(String(name))) "
        "throw new Error(\"saveArtifact: bad name \" + JSON.stringify(name) + \" (letters, digits, . _ - only; no folders)\"); "
        "const b = typeof data === \"string\" ? Buffer.from(data, \"utf8\") : Buffer.from(data); "
        "console.log(%s + \" \" + name + \" \" + b.length + \" \" + b.toString(\"base64\")); };" % json.dumps(marker)
    )
    try:
        proc = subprocess.run([aside, "repl", prelude + "\n" + script], stdout=subprocess.PIPE,
                              timeout=TIMEOUT_S, universal_newlines=True)
    except subprocess.TimeoutExpired:
        print("[error] aside_repl: script exceeded %ss" % TIMEOUT_S)
        return 1

    target = os.path.abspath(out)
    failed = False
    for line in proc.stdout.rstrip("\n").split("\n"):
        if not line.startswith(marker + " "):
            if re.match(r"^TENX_ARTIFACT_[0-9a-f]+ ", line):
                print("IGNORED a line that imitates an artifact (wrong marker)")
            else:
                print(line)
            continue
        parts = line.split(" ")
        name = parts[1] if len(parts) > 1 else ""
        if len(parts) != 4 or not NAME.match(name):
            print("ARTIFACT_ERROR=bad name %s" % json.dumps(name[:80])); failed = True; continue
        path = os.path.join(target, name)
        try:
            os.makedirs(target, exist_ok=True)
            if os.path.islink(path):
                raise OSError("refusing to write through a symlink")
            data = base64.b64decode(parts[3])
            if str(len(data)) != parts[2]:
                raise OSError("truncated: expected %s bytes, decoded %d" % (parts[2], len(data)))
            with open(path, "wb") as f:
                f.write(data)
            print("SAVED=%s bytes=%d" % (path, len(data)))
        except (OSError, ValueError) as e:
            print("ARTIFACT_ERROR=%s: %s" % (path, e)); failed = True
    return 1 if failed else proc.returncode


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
