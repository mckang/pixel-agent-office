#!/usr/bin/env python3
"""SubagentStart (10x agents): record the start time so SubagentStop can check that the
agent actually wrote its decision file during this run."""
import os
import time

from tenx_common import read_input, tenx_dir

data = read_input()
tenx = tenx_dir(data)
agent_id = data.get("agent_id")
if os.path.isdir(tenx) and agent_id:
    runtime = os.path.join(tenx, ".runtime")
    os.makedirs(runtime, exist_ok=True)
    with open(os.path.join(runtime, "%s.start" % os.path.basename(agent_id)), "w") as f:
        f.write(str(time.time()))
