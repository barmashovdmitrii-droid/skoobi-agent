#!/bin/bash
# The programs Skoobi's abilities need, installed as (fake) root through
# enter.sh --root:
#   ffmpeg                      voice messages in and out, sound and video files
#   poppler-utils               pdftotext, which Skoobi reads PDFs with
#   pandoc, tesseract           documents, and text on pictures in Russian,
#                               Kazakh and English, for Skoobi's own use
#   python3-venv, python3-pip   the semantic memory installer uses a Python venv
#   cmake                       builds the multilingual recognition fallback
#   espeak-ng                   local speech for an explicitly configured system voice
#   unzip zip jq file           everyday tools the main Skoobi has too
# Safe to run again: apt skips what is there, and an install that was cut
# short is finished first.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
log() { printf '\n=== %s [%s]\n' "$1" "$(date '+%H:%M:%S')"; }
# A line the app shows to the owner while this runs.
note() { printf '@@ %s\n' "$1"; }

log "apt packages"
note "Скачиваю программы для голоса и документов"
dpkg --configure -a || true
apt-get update
apt-get install -y --no-install-recommends \
  ffmpeg poppler-utils pandoc tesseract-ocr tesseract-ocr-rus tesseract-ocr-kaz \
  python3-pip python3-venv cmake espeak-ng unzip zip jq file
apt-get clean

log "check"
for tool in ffmpeg ffprobe pdftotext pandoc tesseract cmake espeak-ng unzip zip jq file; do
  command -v "$tool" >/dev/null || { echo "missing after the install: $tool" >&2; exit 1; }
done
python3 -c 'import venv, ensurepip'

log "ABILITIES_ROOT_DONE"
