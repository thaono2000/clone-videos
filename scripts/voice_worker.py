#!/usr/bin/env python3
"""Private newline-delimited JSON protocol over inherited stdio, not a network API."""
import contextlib
import json
import sys
from create_dub_audio import ModelStore, create_audio

def serve():
    store = ModelStore()
    protocol = sys.stdout
    try:
        for line in sys.stdin:
            request = {}
            try:
                request = json.loads(line)
                op = request.get("op")
                if op == "shutdown":
                    return
                if op != "generate" or request.get("engine") not in ("voxcpm2", "voxcpm2-multi"):
                    raise ValueError("Unsupported worker request")
                with contextlib.redirect_stdout(sys.stderr):
                    create_audio(request["manifest"], request["output"], request["engine"], store)
                response = {"id": request["id"], "ok": True}
            except Exception as error:
                store.clear()
                response = {"id": request.get("id"), "ok": False, "error": str(error)[:2000]}
            print(json.dumps(response), file=protocol, flush=True)
    finally:
        store.clear()

if __name__ == "__main__":
    serve()
