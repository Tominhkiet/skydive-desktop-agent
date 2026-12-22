"""Local Vietnamese STT. Read framed audio on stdin and return one JSON line per request."""
import argparse
import gc
import io
import itertools
import json
import os
from pathlib import Path
import struct
import sys

os.environ.update(HF_HUB_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1", HF_HUB_DISABLE_IMPLICIT_TOKEN="1")
MAX_BYTES = 25 * 1024 * 1024
DLL_DIRS = []


def prepare_libraries():
    if os.name == "nt":
        # Keep the handles alive so delayed CUDA loads also resolve inside the venv.
        for folder in (Path(sys.prefix) / "Lib/site-packages/nvidia").glob("*/bin"):
            DLL_DIRS.append(os.add_dll_directory(str(folder)))
            os.environ["PATH"] = str(folder) + os.pathsep + os.environ.get("PATH", "")


def decode_audio(payload):
    """Decode the tray and MediaRecorder formats in memory, bounded after resampling."""
    import av
    import numpy as np

    if payload[:4] == b"RIFF" and payload[8:12] == b"WAVE":
        fmt = "wav"
    elif payload[:4] == b"\x1a\x45\xdf\xa3":
        fmt = "matroska"
    elif payload[:4] == b"OggS":
        fmt = "ogg"
    elif payload[4:8] == b"ftyp":
        fmt = "mov"
    else:
        raise ValueError("Unsupported recording")

    resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
    pcm = bytearray()
    with av.open(io.BytesIO(payload), format=fmt, options={"protocol_whitelist": "pipe"}) as container:
        for frame in itertools.chain(container.decode(audio=0), [None]):
            if frame is not None:
                frame.pts = None
            for mono in resampler.resample(frame):
                if len(pcm) + mono.samples * 2 > 300 * 16000 * 2:
                    raise ValueError("Recording exceeds five minutes")
                pcm.extend(mono.to_ndarray().tobytes())
    if not pcm:
        raise ValueError("Empty recording")
    return np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0


def load_model(folder, device):
    for file in ("model.bin", "config.json", "vocabulary.json", "tokenizer.json", "preprocessor_config.json"):
        if not (folder / file).is_file():
            raise FileNotFoundError(file)
    prepare_libraries()
    import ctranslate2
    import numpy as np
    from faster_whisper import WhisperModel

    def start(target):
        model = WhisperModel(
            str(folder), device=target, compute_type="float16" if target == "cuda" else "int8",
            local_files_only=True, cpu_threads=min(os.cpu_count() or 4, 6), num_workers=1,
        )
        # The first decode loads cuBLAS and cuDNN. Report ready only after it succeeds.
        list(model.transcribe(np.zeros(16000, dtype=np.float32), language="vi",
                              beam_size=1, temperature=0, max_new_tokens=2)[0])
        return model

    if device == "auto":
        try:
            if ctranslate2.get_cuda_device_count():
                return start("cuda")
        except (RuntimeError, OSError, ValueError):
            pass
        gc.collect()
        return start("cpu")
    return start(device)


def recognize(model, audio):
    if audio.size < 1600:
        return ""
    segments, _ = model.transcribe(
        audio, language="vi", task="transcribe", beam_size=3, temperature=0.0,
        without_timestamps=True, condition_on_previous_text=False,
        vad_filter=True, vad_parameters={"threshold": 0.35, "min_speech_duration_ms": 64},
    )
    return " ".join(segment.text.strip() for segment in segments).strip()


def send(**message):
    print(json.dumps(message, ensure_ascii=True), flush=True)


def serve(model):
    stream = sys.stdin.buffer
    while True:
        header = stream.read(8)
        if len(header) != 8:
            return
        request_id, length = struct.unpack(">II", header)
        if not 0 < length <= MAX_BYTES:
            return
        payload = stream.read(length)
        if len(payload) != length:
            return
        try:
            audio = decode_audio(payload)
        except Exception:
            send(id=request_id, error="invalid_audio")
            continue
        try:
            send(id=request_id, text=recognize(model, audio))
        except Exception:
            send(id=request_id, error="inference_failed")
            return
        finally:
            del audio, payload


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model-dir", type=Path, required=True)
    parser.add_argument("--device", choices=["auto", "cpu", "cuda"], default="auto")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    try:
        model = load_model(args.model_dir.resolve(), args.device)
    except Exception as exc:
        if args.check:
            print(str(exc), file=sys.stderr)
        send(error="load_failed")
        return 1
    send(ready=True, device=model.model.device, compute=model.model.compute_type)
    if not args.check:
        serve(model)
    return 0


if __name__ == "__main__":
    sys.exit(main())
