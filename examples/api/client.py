import json
import os
from urllib.request import Request, urlopen


def call(path, payload=None):
    port = int(os.getenv("PAPERSTUDIO_PORT", "17890"))
    token = os.environ["PAPERSTUDIO_AGENT_TOKEN"]
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    request = Request(
        f"http://127.0.0.1:{port}/api/v1{path}",
        data=data,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )
    with urlopen(request, timeout=15) as response:
        return json.load(response)


if __name__ == "__main__":
    print(json.dumps(call("/projects"), indent=2, ensure_ascii=False))
