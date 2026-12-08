#!/usr/bin/env python3
"""Compatibility launcher for the 24/7 supervisor.

The supervisor is implemented in Node (agent/src/ops/supervisor.js) because the
pipeline, SQLite bridge and CLI are Node-native and the production host has no
Python runtime. This file exists so systemd/NSSM templates can use the
canonical `runner.py` name; it execs the Node entry point with the same argv.
"""

import os
import shutil
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(ROOT, "agent", "bin", "runner.js")


def main() -> int:
    node = shutil.which("node") or shutil.which("node.exe")
    if not node:
        sys.stderr.write("runner.py: node executable not found on PATH\n")
        return 127
    if not os.path.exists(SCRIPT):
        sys.stderr.write("runner.py: missing %s\n" % SCRIPT)
        return 1
    os.execv(node, [node, SCRIPT] + sys.argv[1:])
    return 1


if __name__ == "__main__":
    sys.exit(main())
