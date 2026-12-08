"""Render Russian speech from local Silero CIS Base files installed beside this script."""

import argparse
import os
from pathlib import Path
import re
import sys
import tempfile
import textwrap

import numpy as np
from ru_normalizr import NormalizeOptions, Normalizer
import soundfile as sf
from silero_stress import load_accentor
import torch

SPEAKER = "ru_oksana"
RATE = 48_000
WEIGHTS = Path(__file__).resolve().with_name("v5_cis_base_nostress.pt")
LATIN_NAMES = {"skoobi": "Скуби", "whatsapp": "Ватсап", "telegram": "Телеграм"}
STRESSES = {"скуби": "Ск+уби", "ватсап": "ватс+ап", "телеграм": "телегр+ам"}


def speech_segments(text, normalizer, accentor):
    text = re.sub(r"\b(?:skoobi|whatsapp|telegram)\b",
                  lambda m: LATIN_NAMES[m[0].lower()], text, flags=re.IGNORECASE)
    normal = normalizer.normalize(text)
    for sentence in re.split(r"(?<=[.!?…])\s+|\n+", normal):
        for part in textwrap.wrap(sentence, width=220):
            if not re.search(r"[а-яё]", part, flags=re.IGNORECASE):
                continue
            stressed = accentor(part)
            yield re.sub(r"[А-Яа-яЁё+]+", lambda m: STRESSES.get(
                m[0].lower().replace("+", ""), m[0]), stressed)


def render(text, dest):
    if not text.strip() or len(text) > 16_000:
        raise ValueError("invalid length")
    fmt = {".wav": "WAV", ".aiff": "AIFF", ".aif": "AIFF"}[dest.suffix.lower()]
    torch.set_num_threads(2)
    torch.set_num_interop_threads(1)
    model = torch.package.PackageImporter(str(WEIGHTS)).load_pickle("tts_models", "model")
    accentor = load_accentor("ru")
    normalizer = Normalizer(NormalizeOptions.tts(remove_links=False))
    pause = np.zeros(round(0.12 * RATE), dtype=np.float32)
    with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as tmp:
        temp = Path(tmp.name)
    try:
        with torch.inference_mode(), sf.SoundFile(str(temp), "w", RATE, 1, format=fmt, subtype="PCM_16") as audio:
            for segment in speech_segments(text, normalizer, accentor):
                samples = model.apply_tts(text=segment, speaker=SPEAKER, sample_rate=RATE)
                if audio.frames:
                    audio.write(pause)
                audio.write(samples.detach().cpu().numpy().reshape(-1))
            if not audio.frames:
                raise ValueError("no speech")
        os.replace(temp, dest)
    finally:
        temp.unlink(missing_ok=True)


def main(args):
    # Existing TypeScript macOS installations have a configurable local 'say' executable.
    if len(args) == 5 and args[:3] == ["-v", SPEAKER, "-o"]:
        text, path = args[4], Path(args[3])
    else:
        parser = argparse.ArgumentParser(description=__doc__)
        parser.add_argument("--file", required=True, type=Path)
        parser.add_argument("--output", required=True, type=Path)
        options = parser.parse_args(args)
        if options.file.stat().st_size > 64_000:
            raise ValueError("input too large")
        text, path = options.file.read_text(encoding="utf-8"), options.output
    render(text, path)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except (OSError, ValueError, RuntimeError, KeyError):
        sys.exit("Silero could not render this voice reply")
