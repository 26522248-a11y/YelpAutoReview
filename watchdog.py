#!/usr/bin/env python3
"""Compatibility launcher for the out-of-process watchdog.

The watchdog logic lives in Node (agent/src/ops/watchdog.js) for the same reason
as runner.py: one runtime, one SQLite driver, one CLI. This launcher preserves
the canonical filename used by service managers and passes argv through
(including `--once`).
"""

import os
import shutil
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(ROOT, "agent", "bin", "watchdog.js")


def main() -> int:
    node = shutil.which("node") or shutil.which("node.exe")
    if not node:
        sys.stderr.write("watchdog.py: node executable not found on PATH\n")
        return 127
    if not os.path.exists(SCRIPT):
        sys.stderr.write("watchdog.py: missing %s\n" % SCRIPT)
        return 1
    os.execv(node, [node, SCRIPT] + sys.argv[1:])
    return 1


if __name__ == "__main__":
    sys.exit(main())
