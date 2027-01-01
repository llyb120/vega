"""Mailbox for a private Vega benchmark. Only transports data, never chooses tools."""
import copy
import json
from pathlib import Path
import sys
import time


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


root = Path(sys.argv[1])
worker = sys.argv[2]
assert worker in ("1", "2", "3")
base = json.loads((root / "static.json").read_text())
base["system"] = base["system"].split("[当前热心市民]")[0]
seq = sys.argv[3] if len(sys.argv) > 3 else ""

# Print a bounded packet per call. Preload only the static system and schemas.
if seq.startswith("prep"):
    index = int(seq[4:]) - 1
    parts = [base["system"][i:i+6100] for i in range(0, len(base["system"]), 6100)]
    parts += [encode(tool) for tool in base["tools"]]
    print("STATIC", index + 1, "/", len(parts))
    print(parts[index])
    print("END STATIC", index + 1)
    sys.exit()


def packet(key, index=0):
    data = (root / ("wire" + worker) / key).read_text()
    parts = [data[i:i+16000] for i in range(0, len(data), 16000)]
    print("REQUEST", key, "PART", index + 1, "/", len(parts))
    print(parts[index])
    print("END", key, "NEXT", key + "-" + str(index+2) if index+1 < len(parts) else "ANSWER")


if seq:
    key = seq.split("-")[0]
    assert key.isdigit() and (root / "claims" / key).read_text() == worker
    if "-" in seq:
        packet(key, int(seq.split("-")[1]) - 1)
        sys.exit()
    data = json.load(sys.stdin)
    assert set(data) <= {"text", "calls"} and data
    for call in data.get("calls", []):
        assert set(call) == {"name", "arguments"} and isinstance(call["name"], str) and isinstance(call["arguments"], dict)
    tmp = root / "answers" / (seq + ".tmp")
    assert not tmp.with_suffix(".json").exists()
    tmp.write_text(encode(data))
    tmp.rename(tmp.with_suffix(".json"))


def transport(body):
    system = body["messages"][0]
    if system["role"] == "system" and system["content"].startswith(base["system"]):
        system["content"] = {"static_system": True, "append": system["content"][len(base["system"]):]}
    if body["tools"] == base["tools"]:
        body["tools"] = {"static_tools": True}
    elif body["tools"]:
        # Delta only when expanding it reconstructs the exact original schemas.
        field = body["tools"][0]["function"]["parameters"]["properties"].get("_matter")
        routed = copy.deepcopy(base["tools"])
        for tool in routed:
            params = tool["function"]["parameters"]
            params["properties"]["_matter"] = field
            params["required"] = ["_matter"] + params.get("required", [])
        if field and body["tools"][:len(routed)] == routed:
            body["tools"] = {"static_tools": True, "add_required_to_each": {"_matter": field},
                             "extra_tools": body["tools"][len(routed):]}
    return encode(body)


wire = root / ("wire" + worker)
wire.mkdir(exist_ok=True)
(root / ("ready" + worker)).write_text("1")
# A claim file is immutable for the lifetime of a run. Avoid probing every
# completed sequence again on each poll when a long round is nearly over.
claimed = {f.name for f in (root / "claims").iterdir()}
while not (root / "done").exists():
    for f in sorted((root / "requests").glob("*.json")):
        if f.stem in claimed:
            continue
        try:
            with (root / "claims" / f.stem).open("x") as h:
                h.write(worker)
        except FileExistsError:
            claimed.add(f.stem)
            continue
        (wire / f.stem).write_text(transport(json.loads(f.read_text())))
        packet(f.stem)
        sys.exit()
    time.sleep(0.025)
print("DONE")
