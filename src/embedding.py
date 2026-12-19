"""Read JSON requests over stdin and return normalized CPU BERT embeddings."""
import base64
import hashlib
import json
from pathlib import Path
import sys


def initialize(path):
    config_file = path / "config.json"
    weight_file = path / "model.safetensors"
    if config_file.stat().st_size > 128 * 1024:
        raise ValueError("Model configuration is too large")
    config = json.loads(config_file.read_text(encoding="utf-8"))
    if (
        config.get("model_type") != "bert"
        or "auto_map" in config
        or not 1 <= config.get("hidden_size", 0) <= 1024
        or not 1 <= config.get("num_hidden_layers", 0) <= 24
        or not 1 <= config.get("vocab_size", 0) <= 250000
        or not 1 <= config.get("num_attention_heads", 0) <= 32
        or not 1 <= config.get("intermediate_size", 0) <= 8192
        or not 1 <= config.get("max_position_embeddings", 0) <= 4096
        or not 0 < weight_file.stat().st_size <= 300 * 1024 * 1024
    ):
        raise ValueError("Expected a local BERT safetensors model")

    import torch
    from transformers import AutoModel, AutoTokenizer, __version__

    torch.set_num_threads(2)
    torch.use_deterministic_algorithms(True)
    tokenizer = AutoTokenizer.from_pretrained(path, local_files_only=True, trust_remote_code=False)
    model = AutoModel.from_pretrained(path, local_files_only=True, trust_remote_code=False, use_safetensors=True).eval()
    ctx = hashlib.sha256(f"bert-mean-l2-256/v1:{torch.__version__}:{__version__}".encode())
    for name in ["config.json", "model.safetensors", "tokenizer.json", "tokenizer_config.json", "vocab.txt", "special_tokens_map.json", "added_tokens.json"]:
        file = path / name
        if file.is_file():
            with file.open("rb") as handle:
                ctx.update(name.encode())
                ctx.update(hashlib.file_digest(handle, "sha256").digest())

    def embed(texts):
        if not texts:
            return []
        if len(texts) > 32 or any(not isinstance(text, str) or len(text) > 5000 for text in texts):
            raise ValueError("Invalid text batch")
        inputs = tokenizer(texts, padding=True, truncation=True, max_length=256, return_tensors="pt")
        with torch.inference_mode():
            hidden = model(**inputs).last_hidden_state
            mask = inputs.attention_mask.unsqueeze(-1)
            pooled = (hidden * mask).sum(dim=1) / mask.sum(dim=1).clamp_min(1)
            vectors = torch.nn.functional.normalize(pooled, p=2, dim=1).numpy().astype("<f4", copy=False)
            return [base64.b64encode(row.tobytes()).decode("ascii") for row in vectors]

    return ctx.hexdigest(), config["hidden_size"], embed


def main():
    version, dimensions, embed = initialize(Path(sys.argv[1]))
    for line in sys.stdin:
        request = json.loads(line)
        vectors = embed(request["texts"])
        print(json.dumps({"id": request["id"], "version": version, "dimensions": dimensions, "vectors": vectors}), flush=True)


if __name__ == "__main__":
    main()
