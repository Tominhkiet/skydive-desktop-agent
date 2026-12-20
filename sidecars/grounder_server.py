"""Optional local GPU visual grounder sidecar for Skydive Desktop Agent.

Loopback FastAPI server (127.0.0.1:8001) exposing an OpenAI-compatible
POST /v1/chat/completions endpoint for stateless 1-shot UI grounding.
Follows DeskDive engine/grounder/serve.py patterns:
- bfloat16 on CUDA (float32 CPU fallback)
- deterministic decoding (do_sample=False, enable_thinking=False)
- threading.Lock() serializing GPU inference
- normalize_answer() normalizing coordinates into norm1000 ([0, 1000])
- screenshot-scrubbed HTTP 422 validation error responses
"""

from __future__ import annotations

import base64
import io
import json
import os
import re
import threading
import time
import uuid
from typing import Any, Dict, List, Optional, Tuple

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8001
DEFAULT_MODEL_ID = "Qwen/Qwen2.5-VL-7B-Instruct"
MAX_IMAGE_EDGE = 1280

_INFERENCE_LOCK = threading.Lock()
_DATA_URL_RE = re.compile(r"^data:image/[a-zA-Z0-9.+-]+;base64,", re.IGNORECASE)
_FENCED_JSON_RE = re.compile(r"```(?:json)?\s*([\s\S]*?)```", re.IGNORECASE)


def scrub_screenshots(obj: Any) -> Any:
    """Recursively scrub base64 image payloads so 422 errors never echo screenshots."""
    if isinstance(obj, str):
        if _DATA_URL_RE.match(obj) or (len(obj) > 256 and "/" in obj and "+" in obj and " " not in obj[:128]):
            return f"[image scrubbed ({len(obj)} chars)]"
        return obj
    if isinstance(obj, list):
        return [scrub_screenshots(item) for item in obj]
    if isinstance(obj, tuple):
        return [scrub_screenshots(item) for item in obj]
    if isinstance(obj, dict):
        return {k: scrub_screenshots(v) for k, v in obj.items()}
    return obj


def _clamp_norm1000(val: float) -> int:
    return max(0, min(1000, int(round(val))))


def _to_norm1000(val: float, axis: str, space: str, width: Optional[int], height: Optional[int]) -> int:
    if space == "normalized":
        return _clamp_norm1000(val * 1000.0)
    if space == "pixel":
        denom = width if axis == "x" else height
        if denom and denom > 0:
            return _clamp_norm1000((val / float(denom)) * 1000.0)
    return _clamp_norm1000(val)


def _infer_space(declared: Optional[str], values: List[float], width: Optional[int], height: Optional[int]) -> str:
    if declared:
        s = str(declared).strip().lower()
        if s in ("norm1000", "0_1000", "1000"):
            return "norm1000"
        if s in ("normalized", "norm", "0_1", "unit"):
            return "normalized"
        if s in ("pixel", "pixels", "px"):
            return "pixel"
    if not values:
        return "norm1000"
    max_v = max(abs(v) for v in values)
    if max_v <= 1.0:
        return "normalized"
    if max_v <= 1000.0:
        return "norm1000"
    if width and height:
        return "pixel"
    return "norm1000"


def _extract_json(raw_text: str) -> Optional[Any]:
    text = (raw_text or "").strip()
    if not text:
        return None
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass
    m = _FENCED_JSON_RE.search(text)
    if m:
        try:
            return json.loads(m.group(1).strip())
        except json.JSONDecodeError:
            pass
    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        try:
            return json.loads(text[start : end + 1])
        except json.JSONDecodeError:
            pass
    return None


def _normalize_entry(
    entry: Dict[str, Any],
    fallback_space: Optional[str],
    width: Optional[int],
    height: Optional[int],
) -> Optional[Dict[str, Any]]:
    declared = entry.get("space") or entry.get("coord_space") or fallback_space
    raw_bbox = entry.get("bbox") or entry.get("box")
    raw_x = entry.get("x")
    raw_y = entry.get("y")
    if isinstance(entry.get("point"), list) and len(entry["point"]) >= 2:
        raw_x, raw_y = entry["point"][0], entry["point"][1]

    bbox_out: Optional[List[int]] = None
    if isinstance(raw_bbox, list) and len(raw_bbox) == 4:
        try:
            vals = [float(v) for v in raw_bbox]
            sp = _infer_space(declared, vals, width, height)
            x1 = _to_norm1000(vals[0], "x", sp, width, height)
            y1 = _to_norm1000(vals[1], "y", sp, width, height)
            x2 = _to_norm1000(vals[2], "x", sp, width, height)
            y2 = _to_norm1000(vals[3], "y", sp, width, height)
            bbox_out = [min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2)]
        except (TypeError, ValueError):
            bbox_out = None

    x_out: Optional[int] = None
    y_out: Optional[int] = None
    if raw_x is not None and raw_y is not None:
        try:
            fx, fy = float(raw_x), float(raw_y)
            sp = _infer_space(declared, [fx, fy], width, height)
            x_out = _to_norm1000(fx, "x", sp, width, height)
            y_out = _to_norm1000(fy, "y", sp, width, height)
        except (TypeError, ValueError):
            x_out, y_out = None, None
    elif bbox_out is not None:
        x_out = (bbox_out[0] + bbox_out[2]) // 2
        y_out = (bbox_out[1] + bbox_out[3]) // 2

    if x_out is None or y_out is None:
        return None

    out: Dict[str, Any] = {
        "space": "norm1000",
        "x": x_out,
        "y": y_out,
    }
    if bbox_out is not None:
        out["bbox"] = bbox_out
    label = entry.get("label") or entry.get("name") or entry.get("text")
    if isinstance(label, str) and label.strip():
        out["label"] = label.strip()
    if entry.get("confidence") is not None:
        try:
            out["confidence"] = max(0.0, min(1.0, float(entry["confidence"])))
        except (TypeError, ValueError):
            pass
    return out


def normalize_answer(
    raw_text: str,
    width: Optional[int] = None,
    height: Optional[int] = None,
) -> str:
    """Normalize model text into a canonical norm1000 JSON string."""
    parsed = _extract_json(raw_text)
    if not isinstance(parsed, dict):
        return json.dumps({"space": "norm1000", "found": False, "reason": "unparseable_output"})

    if parsed.get("found") is False or parsed.get("not_found") is True:
        return json.dumps(
            {
                "space": "norm1000",
                "found": False,
                "reason": str(parsed.get("reason") or "not_visible"),
            }
        )

    root_space = parsed.get("space") or parsed.get("coord_space")
    candidates_in = parsed.get("candidates")
    candidates_out: List[Dict[str, Any]] = []
    if isinstance(candidates_in, list):
        for cand in candidates_in:
            if isinstance(cand, dict):
                norm_cand = _normalize_entry(cand, root_space, width, height)
                if norm_cand is not None:
                    candidates_out.append(norm_cand)

    primary = _normalize_entry(parsed, root_space, width, height)
    if primary is None and candidates_out:
        primary = dict(candidates_out[0])
    if primary is None:
        return json.dumps({"space": "norm1000", "found": False, "reason": "no_coordinates"})

    primary["space"] = "norm1000"
    if candidates_out:
        primary["candidates"] = candidates_out
    return json.dumps(primary, ensure_ascii=False)


def _decode_image_data_url(url: str):
    from PIL import Image

    cleaned = _DATA_URL_RE.sub("", url.strip())
    raw = base64.b64decode(cleaned)
    img = Image.open(io.BytesIO(raw)).convert("RGB")
    w, h = img.size
    if max(w, h) > MAX_IMAGE_EDGE:
        ratio = MAX_IMAGE_EDGE / float(max(w, h))
        img = img.resize((max(1, int(round(w * ratio))), max(1, int(round(h * ratio)))), Image.Resampling.LANCZOS)
    return img, w, h


class GrounderRuntime:
    def __init__(self, model_id: str) -> None:
        self.model_id = model_id
        self.model: Any = None
        self.processor: Any = None
        self.device = "cpu"
        self.loaded = False

    def load(self) -> None:
        import torch
        from transformers import AutoModelForImageTextToText, AutoProcessor

        use_cuda = torch.cuda.is_available()
        dtype = torch.bfloat16 if use_cuda else torch.float32
        self.device = "cuda" if use_cuda else "cpu"
        self.processor = AutoProcessor.from_pretrained(self.model_id)
        self.model = AutoModelForImageTextToText.from_pretrained(
            self.model_id,
            torch_dtype=dtype,
            device_map="auto" if use_cuda else None,
        )
        if not use_cuda:
            self.model.to("cpu")
        self.model.eval()
        self.loaded = True

    def infer(self, messages: List[Dict[str, Any]], max_tokens: int = 220) -> Tuple[str, int, int]:
        import torch

        if not self.loaded:
            self.load()

        images = []
        orig_w: Optional[int] = None
        orig_h: Optional[int] = None
        hf_messages = []

        for msg in messages:
            role = msg.get("role", "user")
            content = msg.get("content", "")
            if isinstance(content, str):
                hf_messages.append({"role": role, "content": [{"type": "text", "text": content}]})
                continue
            parts = []
            if isinstance(content, list):
                for part in content:
                    if not isinstance(part, dict):
                        continue
                    ptype = part.get("type")
                    if ptype == "text":
                        parts.append({"type": "text", "text": str(part.get("text", ""))})
                    elif ptype == "image_url":
                        img_url = part.get("image_url")
                        url_str = img_url.get("url", "") if isinstance(img_url, dict) else str(img_url or "")
                        if url_str:
                            img, w, h = _decode_image_data_url(url_str)
                            images.append(img)
                            orig_w, orig_h = w, h
                            parts.append({"type": "image"})
            hf_messages.append({"role": role, "content": parts})

        with _INFERENCE_LOCK:
            try:
                prompt = self.processor.apply_chat_template(
                    hf_messages,
                    tokenize=False,
                    add_generation_prompt=True,
                    enable_thinking=False,
                )
            except TypeError:
                prompt = self.processor.apply_chat_template(
                    hf_messages,
                    tokenize=False,
                    add_generation_prompt=True,
                )

            inputs = self.processor(
                text=[prompt],
                images=images if images else None,
                return_tensors="pt",
                padding=True,
            )
            inputs = {k: v.to(self.model.device) if hasattr(v, "to") else v for k, v in inputs.items()}
            prompt_tokens = int(inputs["input_ids"].shape[-1]) if "input_ids" in inputs else 0

            with torch.inference_mode():
                generated = self.model.generate(
                    **inputs,
                    max_new_tokens=max(16, min(512, int(max_tokens or 220))),
                    do_sample=False,
                )

            gen_tokens = generated[0][prompt_tokens:]
            completion_tokens = int(gen_tokens.shape[-1])
            decoded = self.processor.decode(gen_tokens, skip_special_tokens=True)

        normalized = normalize_answer(decoded, width=orig_w, height=orig_h)
        return normalized, prompt_tokens, completion_tokens


def create_app(model_id: Optional[str] = None):
    from fastapi import FastAPI, Request
    from fastapi.exceptions import RequestValidationError
    from fastapi.responses import JSONResponse
    from pydantic import BaseModel, Field

    runtime = GrounderRuntime(model_id or os.environ.get("SKYDIVE_GROUNDER_MODEL", DEFAULT_MODEL_ID))
    app = FastAPI(title="Skydive Local Grounder Sidecar", version="2.0.0")

    class ChatCompletionRequest(BaseModel):
        model: str = Field(default="grounder")
        messages: List[Dict[str, Any]]
        temperature: float = Field(default=0.0)
        max_tokens: int = Field(default=220, ge=16, le=512)
        enable_thinking: bool = Field(default=False)
        chat_template_kwargs: Optional[Dict[str, Any]] = None

    @app.exception_handler(RequestValidationError)
    async def scrubbed_validation_handler(_request: Request, exc: RequestValidationError):
        scrubbed_errors = scrub_screenshots(exc.errors())
        return JSONResponse(status_code=422, content={"detail": scrubbed_errors})

    @app.get("/health")
    def health():
        return {
            "status": "ok",
            "service": "skydive-grounder",
            "model": runtime.model_id,
            "loaded": runtime.loaded,
            "device": runtime.device,
        }

    @app.post("/v1/chat/completions")
    def chat_completions(req: ChatCompletionRequest):
        started = time.perf_counter()
        content, prompt_tokens, completion_tokens = runtime.infer(req.messages, max_tokens=req.max_tokens)
        elapsed_ms = int((time.perf_counter() - started) * 1000)
        return {
            "id": f"ground-{uuid.uuid4().hex[:12]}",
            "object": "chat.completion",
            "created": int(time.time()),
            "model": req.model or runtime.model_id,
            "choices": [
                {
                    "index": 0,
                    "message": {"role": "assistant", "content": content},
                    "finish_reason": "stop",
                }
            ],
            "usage": {
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "total_tokens": prompt_tokens + completion_tokens,
            },
            "latency_ms": elapsed_ms,
        }

    return app


def main() -> None:
    import uvicorn

    host = os.environ.get("SKYDIVE_GROUNDER_HOST", DEFAULT_HOST).strip() or DEFAULT_HOST
    if host not in ("127.0.0.1", "localhost", "::1") and os.environ.get("SKYDIVE_ALLOW_NON_LOOPBACK") != "1":
        raise SystemExit(
            f"Refusing to bind non-loopback host '{host}'. Set SKYDIVE_ALLOW_NON_LOOPBACK=1 to override."
        )
    port = int(os.environ.get("SKYDIVE_GROUNDER_PORT", str(DEFAULT_PORT)))
    app = create_app()
    uvicorn.run(app, host=host, port=port, log_level="info")


if __name__ == "__main__":
    main()
