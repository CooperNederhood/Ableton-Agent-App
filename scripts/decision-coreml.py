"""Persistent local JSON-lines adapter for the pinned laya-coreml runtime."""

import json
import sys

import laya_coreml
from huggingface_hub import snapshot_download

path = snapshot_download("aac6fef/" + sys.argv[1], revision=sys.argv[2], local_files_only=True)
model = laya_coreml.load(path, local_files_only=True)
print(json.dumps({"ready": True, "units": model.compute_units}), flush=True)
for line in sys.stdin:
    request = json.loads(line)
    try:
        result = model.predict(request["state"], request["questions"])
    except ValueError as error:
        result = {"error": str(error)}
    print(json.dumps(result, allow_nan=False), flush=True)
