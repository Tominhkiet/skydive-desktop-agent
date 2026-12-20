"""Optional local GPU System-1 Decider sidecar for Skydive Desktop Agent.

Loopback FastAPI server (127.0.0.1:8000) exposing POST /v1/decider and
POST /v1/systemone for fast frame verification, condition assessment, and
risk escalation following DeskDive engine/vlx/ patterns:
- bfloat16 on CUDA (float32 CPU fallback)
- deterministic decoding (do_sample=False, enable_thinking=False)
- threading.Lock() serializing GPU inference
- HIGH = 0.8, LOW = 0.2 fail-closed thresholding
- screenshot-scrubbed HTTP 422 validation error responses
"""

from __future__ import annotations

import base64
import io
import math
import os
import re
import threading
import time
from typing import Any, Dict, List, Literal, Optional, Tuple

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8000
DEFAULT_MODEL_ID = "LiquidAI/d1-2B"
MAX_IMAGE_EDGE = 1024

HIGH = 0.8
LOW = 0.2

_INFERENCE_LOCK = threading.Lock()
_DATA_URL_RE = re.compile(r"^data:image/[a-zA-Z0-9.+-]+;base64,", re.IGNORECASE)

DeciderKind = Literal["verify_frames", "assess_condition", "risk_escalation"]


def scrub_screenshots(obj: Any) -> Any:
    """Recursively scrub base64 image payloads so 422 responses never echo screenshots."""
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


def map_score_to_verdict(kind: str, prob_yes: float, high: float = HIGH, low: float = LOW) -> str:
    """Apply DeskDive HIGH=0.8 / LOW=0.2 thresholds with fail-closed semantics."""
    p = max(0.0, min(1.0, float(prob_yes)))
    if kind == "risk_escalation":
        if p >= high:
            return "Review"
        if p <= low:
            return "Allow"
        # Ambiguous band fails closed to Review
        return "Review"

    if kind == "assess_condition":
        if p >= high:
            return "True"
        if p <= low:
            return "False"
        return "Uncertain"

    # verify_frames
    if p >= high:
        return "Confirmed"
    if p <= low:
        return "Contradicted"
    return "Uncertain"


def _decode_image(data_url: Optional[str]):
    if not data_url:
        return None
    from PIL import Image

    cleaned = _DATA_URL_RE.sub("", data_url.strip())
    raw = base64.b64decode(cleaned)
    img = Image.open(io.BytesIO(raw)).convert("RGB")
    w, h = img.size
    if max(w, h) > MAX_IMAGE_EDGE:
        ratio = MAX_IMAGE_EDGE / float(max(w, h))
        img = img.resize((max(1, int(round(w * ratio))), max(1, int(round(h * ratio)))), Image.Resampling.LANCZOS)
    return img


def _build_prompt(
    kind: str,
    expected_effect: str,
    condition: str,
    action: Optional[Dict[str, Any]],
) -> str:
    if kind == "risk_escalation":
        action_desc = str(action or {})
        return (
            "You are a desktop safety classifier. Could executing the following desktop action "
            "cause destructive, financial, external-communication, or privileged-system impact?\n"
            f"Action: {action_desc}\n"
            "Answer strictly YES or NO."
        )
    if kind == "assess_condition":
        return (
            "You are a visual condition verifier. Is the following condition currently satisfied "
            "in the desktop screenshot?\n"
            f"Condition: {condition}\n"
            "Answer strictly YES or NO."
        )
    return (
        "You are a desktop action verifier. Compare the BEFORE and AFTER screenshots. "
        "Did the expected effect clearly happen?\n"
        f"Expected effect: {expected_effect}\n"
        "Answer strictly YES or NO."
    )


def _extract_yes_probability(logits_1d, tokenizer) -> Optional[float]:
    yes_ids = set()
    no_ids = set()
    for word in ("YES", "Yes", "yes"):
        ids = tokenizer.encode(word, add_special_tokens=False)
        if ids:
            yes_ids.add(ids[0])
    for word in ("NO", "No", "no"):
        ids = tokenizer.encode(word, add_special_tokens=False)
        if ids:
            no_ids.add(ids[0])

    if not yes_ids or not no_ids:
        return None

    yes_logit = max(float(logits_1d[i]) for i in yes_ids)
    no_logit = max(float(logits_1d[i]) for i in no_ids)
    max_l = max(yes_logit, no_logit)
    exp_yes = math.exp(yes_logit - max_l)
    exp_no = math.exp(no_logit - max_l)
    return exp_yes / (exp_yes + exp_no)


def _parse_yes_no_text(decoded: str) -> float:
    token = (decoded or "").strip().lower()
    if token.startswith("yes") or token.startswith("true"):
        return 0.9
    if token.startswith("no") or token.startswith("false"):
        return 0.1
    return 0.5


class DeciderRuntime:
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

    def decide(
        self,
        kind: str,
        before_image: Optional[str],
        after_image: Optional[str],
        expected_effect: str,
        condition: str,
        action: Optional[Dict[str, Any]],
    ) -> Tuple[str, float, str]:
        import torch

        if not self.loaded:
            self.load()

        images = []
        parts: List[Dict[str, Any]] = []
        before_img = _decode_image(before_image)
        after_img = _decode_image(after_image)

        if before_img is not None:
            images.append(before_img)
            parts.append({"type": "text", "text": "BEFORE:"})
            parts.append({"type": "image"})
        if after_img is not None:
            images.append(after_img)
            parts.append({"type": "text", "text": "AFTER:" if before_img is not None else "SCREEN:"})
            parts.append({"type": "image"})

        prompt_text = _build_prompt(kind, expected_effect, condition, action)
        parts.append({"type": "text", "text": prompt_text})
        hf_messages = [{"role": "user", "content": parts}]

        with _INFERENCE_LOCK:
            try:
                formatted = self.processor.apply_chat_template(
                    hf_messages,
                    tokenize=False,
                    add_generation_prompt=True,
                    enable_thinking=False,
                )
            except TypeError:
                formatted = self.processor.apply_chat_template(
                    hf_messages,
                    tokenize=False,
                    add_generation_prompt=True,
                )

            inputs = self.processor(
                text=[formatted],
                images=images if images else None,
                return_tensors="pt",
                padding=True,
            )
            inputs = {k: v.to(self.model.device) if hasattr(v, "to") else v for k, v in inputs.items()}
            prompt_len = int(inputs["input_ids"].shape[-1]) if "input_ids" in inputs else 0

            with torch.inference_mode():
                output = self.model.generate(
                    **inputs,
                    max_new_tokens=4,
                    do_sample=False,
                    return_dict_in_generate=True,
                    output_scores=True,
                )

            tokenizer = getattr(self.processor, "tokenizer", self.processor)
            prob_yes: Optional[float] = None
            if getattr(output, "scores", None):
                first_logits = output.scores[0][0]
                prob_yes = _extract_yes_probability(first_logits, tokenizer)

            gen_ids = output.sequences[0][prompt_len:]
            decoded = tokenizer.decode(gen_ids, skip_special_tokens=True).strip()
            if prob_yes is None:
                prob_yes = _parse_yes_no_text(decoded)

        verdict = map_score_to_verdict(kind, prob_yes, high=HIGH, low=LOW)
        return verdict, round(float(prob_yes), 4), decoded


def create_app(model_id: Optional[str] = None):
    from fastapi import FastAPI, Request
    from fastapi.exceptions import RequestValidationError
    from fastapi.responses import JSONResponse
    from pydantic import BaseModel, Field

    runtime = DeciderRuntime(model_id or os.environ.get("SKYDIVE_DECIDER_MODEL", DEFAULT_MODEL_ID))
    app = FastAPI(title="Skydive Local System-1 Decider Sidecar", version="2.0.0")

    class DeciderRequest(BaseModel):
        kind: DeciderKind = Field(default="verify_frames")
        before_image: Optional[str] = None
        after_image: Optional[str] = None
        expected_effect: str = Field(default="")
        condition: str = Field(default="")
        action: Optional[Dict[str, Any]] = None

    @app.exception_handler(RequestValidationError)
    async def scrubbed_validation_handler(_request: Request, exc: RequestValidationError):
        scrubbed_errors = scrub_screenshots(exc.errors())
        return JSONResponse(status_code=422, content={"detail": scrubbed_errors})

    @app.get("/health")
    def health():
        return {
            "status": "ok",
            "service": "skydive-decider",
            "model": runtime.model_id,
            "loaded": runtime.loaded,
            "device": runtime.device,
            "thresholds": {"high": HIGH, "low": LOW},
        }

    def _handle_decide(req: DeciderRequest) -> Dict[str, Any]:
        started = time.perf_counter()
        verdict, prob_yes, raw_answer = runtime.decide(
            kind=req.kind,
            before_image=req.before_image,
            after_image=req.after_image,
            expected_effect=req.expected_effect,
            condition=req.condition,
            action=req.action,
        )
        elapsed_ms = int((time.perf_counter() - started) * 1000)
        return {
            "kind": req.kind,
            "verdict": verdict,
            "score": prob_yes,
            "prob_yes": prob_yes,
            "thresholds": {"high": HIGH, "low": LOW},
            "raw_answer": raw_answer,
            "latency_ms": elapsed_ms,
        }

    @app.post("/v1/decider")
    def decide_v1(req: DeciderRequest):
        return _handle_decide(req)

    @app.post("/v1/systemone")
    def systemone_v1(req: DeciderRequest):
        return _handle_decide(req)

    return app


def main() -> None:
    import uvicorn

    host = os.environ.get("SKYDIVE_DECIDER_HOST", DEFAULT_HOST).strip() or DEFAULT_HOST
    if host not in ("127.0.0.1", "localhost", "::1") and os.environ.get("SKYDIVE_ALLOW_NON_LOOPBACK") != "1":
        raise SystemExit(
            f"Refusing to bind non-loopback host '{host}'. Set SKYDIVE_ALLOW_NON_LOOPBACK=1 to override."
        )
    port = int(os.environ.get("SKYDIVE_DECIDER_PORT", str(DEFAULT_PORT)))
    app = create_app()
    uvicorn.run(app, host=host, port=port, log_level="info")


if __name__ == "__main__":
    main()
