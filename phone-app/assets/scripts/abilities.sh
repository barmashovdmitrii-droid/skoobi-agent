#!/bin/bash
# Teaches a freshly installed Skoobi what the main one can do, as the skoobi
# user; abilities-root.sh has installed the programs this needs.
# - Voice messages in: local GigaAM, with a multilingual fallback.
# - Voice answers out: the local Russian Oksana voice from Silero.
# - Memory by meaning: Skoobi's own small model for it, switched on where
#   this device is quick enough with it.
# - Web search: on.
# The downloaded models live outside Skoobi's app folder,
# so a Skoobi update does not take it away. The choices go into Skoobi's .env,
# and the app restarts Skoobi afterwards. Safe to run again: finished parts
# are skipped, and a setting the owner changed by hand is left alone.
set -euo pipefail
KIT="$HOME/.local/share/skoobi-kit"
APP="$HOME/.skoobi/app/skoobi-agent"
INSTANCE="$HOME/.skoobi/instances/default"
ENV_FILE="$INSTANCE/.env"
WHISPER_CLI="$HOME/.local/bin/whisper-cli"

WHISPER_TAG=v1.9.6
WHISPER_COMMIT=96ec4d9823e9d0211944172da35f9f29134af990
# The multilingual fallback from 0.7.11, pinned to its source and model.
MODELS=https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1
BASE=ggml-base-q5_1.bin
BASE_SHA=422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898

log() { printf '\n=== %s [%s]\n' "$1" "$(date '+%H:%M:%S')"; }
# A line the app shows to the owner while this runs.
note() { printf '@@ %s\n' "$1"; }

[ -f "$ENV_FILE" ] || { echo "no $ENV_FILE: Skoobi is not installed" >&2; exit 1; }

# KEY's value in Skoobi's .env without its quotes; nothing if it is not there.
env_value() {
  sed -n "s/^$1=//p" "$ENV_FILE" | head -1 |
    sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

# Writes KEY="value" into Skoobi's .env in place of the old line, or adds it.
set_env() {
  local key="$1" value="$2" tmp
  [ "$(env_value "$key")" = "$value" ] && return 0
  tmp="$(mktemp "$ENV_FILE.kit.XXXXXX")"
  awk -v k="$key" -v line="$key=\"$value\"" '
    index($0, k "=") == 1 { if (!done) { print line; done = 1 }; next }
    { print }
    END { if (!done) print line }' "$ENV_FILE" > "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
  echo "set $key"
}

build_whisper() {
  if [ -x "$WHISPER_CLI" ] &&
      [ "$(cat "$KIT/whisper.version" 2>/dev/null)" = "$WHISPER_COMMIT" ]; then
    log "whisper.cpp $WHISPER_TAG is built"
    return 0
  fi
  log "whisper.cpp $WHISPER_TAG: source"
  note "Собираю резервное распознавание для других языков"
  rm -rf "$KIT/src"
  mkdir -p "$KIT/src" "$HOME/.local/bin"
  git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$WHISPER_TAG" \
    https://github.com/ggml-org/whisper.cpp.git "$KIT/src/whisper.cpp"
  local got
  got="$(git -C "$KIT/src/whisper.cpp" rev-parse HEAD)"
  if [ "$got" != "$WHISPER_COMMIT" ]; then
    echo "whisper.cpp $WHISPER_TAG is commit $got, expected $WHISPER_COMMIT" >&2
    exit 1
  fi

  # One compiler per 700 MB of free memory, three at most: a phone that runs
  # out of memory kills the whole app, and Android also ends an app's
  # programs when there are too many of them at once.
  local cores free_mb jobs
  cores="$(nproc)"
  free_mb="$(awk '/^MemAvailable:/ { print int($2 / 1024) }' /proc/meminfo 2>/dev/null || true)"
  jobs=$(( ${free_mb:-1400} / 700 ))
  [ "$jobs" -lt 1 ] && jobs=1
  [ "$jobs" -gt "$cores" ] && jobs="$cores"
  [ "$jobs" -gt 3 ] && jobs=3
  log "whisper.cpp: build, $jobs at a time"
  cd "$KIT/src/whisper.cpp"
  cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
    -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF -DWHISPER_BUILD_EXAMPLES=ON
  cmake --build build --target whisper-cli -j "$jobs"
  install -m 755 build/bin/whisper-cli "$WHISPER_CLI.new"
  # Its help is read whole before it is looked at: a reader that stops at the
  # first match would end whisper-cli in the middle of printing, and that
  # counts as a failure here.
  local help
  help="$("$WHISPER_CLI.new" --help 2>&1 || true)"
  case "$help" in
    *usage*) ;;
    *) echo "the new whisper-cli does not run" >&2; exit 1 ;;
  esac
  mv "$WHISPER_CLI.new" "$WHISPER_CLI"
  cd "$KIT"
  rm -rf "$KIT/src"
  echo "$WHISPER_COMMIT" > "$KIT/whisper.version"
}

# Downloads a file once and checks it against its SHA-256; a download cut short
# goes on from where it stopped.
fetch_file() {
  local url="$1" dest="$2" sha="$3" name
  name="$(basename "$dest")"
  [ -f "$dest" ] && return 0
  mkdir -p "$(dirname "$dest")"
  log "download $name"
  if [ -f "$dest.part" ] && echo "$sha  $dest.part" | sha256sum -c --quiet - 2>/dev/null; then
    mv "$dest.part" "$dest"
    return 0
  fi
  local rc=0
  curl -fL --retry 5 --retry-delay 5 -C - -sS -o "$dest.part" "$url" || rc=$?
  if [ "$rc" -ne 0 ]; then
    # 22: the server refused, as it does for a .part that is already whole
    # yet wrong; 33: it cannot resume. Start over next time.
    { [ "$rc" -eq 22 ] || [ "$rc" -eq 33 ]; } && rm -f "$dest.part"
    echo "$name: the download failed (curl $rc)" >&2
    exit 1
  fi
  if ! echo "$sha  $dest.part" | sha256sum -c --quiet -; then
    rm -f "$dest.part"
    echo "$name failed its checksum" >&2
    exit 1
  fi
  mv "$dest.part" "$dest"
}

prompt_file() {
  [ -z "$(env_value WHISPER_PROMPT_FILE)" ] || return 0
  local file="$INSTANCE/whisper-prompt.txt" name
  if [ ! -f "$file" ]; then
    name="$(env_value ASSISTANT_NAME)"
    case "$name" in
      '' | Скуби | Skoobi | Scooby) printf 'Скуби, Skoobi.\n' > "$file" ;;
      *) printf 'Скуби, Skoobi, %s.\n' "$name" > "$file" ;;
    esac
    chmod 600 "$file"
  fi
  set_env WHISPER_PROMPT_FILE "$file"
}

# Keep an existing multilingual recognizer. New installations use the light
# model for audio GigaAM cannot transcribe or languages it does not cover.
install_fallback() {
  local bin model
  bin="$(env_value WHISPER_BIN)"
  if ! command -v "${bin:-$WHISPER_CLI}" >/dev/null 2>&1; then
    build_whisper
    set_env WHISPER_BIN "$WHISPER_CLI"
  elif [ -z "$bin" ]; then
    set_env WHISPER_BIN "$WHISPER_CLI"
  fi
  model="$(env_value WHISPER_MODEL)"
  if [ ! -s "$model" ]; then
    note "Скачиваю лёгкую модель для других языков"
    fetch_file "$MODELS/$BASE" "$KIT/models/$BASE" "$BASE_SHA"
    [ -n "$(env_value WHISPER_LANG)" ] || set_env WHISPER_LANG auto
    [ -n "$(env_value WHISPER_NO_GPU)" ] || set_env WHISPER_NO_GPU true
    [ -n "$(env_value WHISPER_ACCURACY_MODE)" ] || set_env WHISPER_ACCURACY_MODE single
    set_env WHISPER_MODEL "$KIT/models/$BASE"
  fi
  prompt_file
}

# Use the same verified ARM64 Linux runtimes as the installed agent. Ubuntu
# handles recognition and synthesis inside the phone app's proot.
install_voice() {
  note "Ставлю локальное распознавание GigaAM"
  python3 -B "$APP/scripts/install-gigaam.py"

  # 0.7.11 set Edge on every stock install. Migrate that default only
  # after the installer has actually synthesized its sample with Oksana.
  case "$(env_value TTS_PROVIDER)" in
    '' | local | edge | silero)
      note "Ставлю русский голос Оксаны"
      python3 -B "$APP/scripts/install-oksana.py"
      set_env TTS_PROVIDER silero
      ;;
  esac
}

# ---- memory by meaning ---------------------------------------------------

# Skoobi finds what it was told to remember by meaning, not only by the same
# words: a small multilingual model (E5) turns every remembered fact and
# every question into numbers on this device, and nothing is sent anywhere.
# Skoobi's own setup script names the model, its checksums and the Python
# packages, and has the last word here. Its downloads and its pip run are done
# first, because the script gives each of them five minutes, and a phone on a
# slow link needs longer for 470 MB.
#
# Skoobi starts the model anew for a question that comes after a minute of
# quiet and waits up to 15 seconds for it. A device that needs longer than
# MEMORY_MAX_MS for such a start would answer every message later and still
# search by words, so there the search by meaning stays off.
MEMORY_MAX_MS=9000

# What Skoobi's setup script wants: "file <name> <url> <size> <sha-256>" and
# "package <name==version>" lines. -B: Python must not leave its compiled copy
# (scripts/__pycache__) in Skoobi's app folder. Skoobi's installer takes such
# a file for the owner's own and refuses to update Skoobi over it.
memory_plan() {
  python3 -I -B - "$1" <<'PLAN'
import importlib.util
import sys

spec = importlib.util.spec_from_file_location("skoobi_memory_setup", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
base = "https://huggingface.co/intfloat/multilingual-e5-small/resolve"
for name, (remote, size, digest) in module.FILES.items():
    print("file", name, f"{base}/{module.REVISION}/{remote}", size, digest)
for package in module.PACKAGES:
    print("package", package)
PLAN
}

install_memory() {
  local dir="$1" setup="$2" plan kind a b c d
  local packages=()
  mkdir -p "$dir/model"
  chmod 700 "$dir" "$dir/model"
  if plan="$(memory_plan "$setup" 2>/dev/null)" && [ -n "$plan" ]; then
    note "Скачиваю модель для памяти по смыслу, 490 МБ"
    while read -r kind a b c d; do
      case "$kind" in
        file) fetch_file "$b" "$dir/model/$a" "$d" ;;
        package) packages+=("$a") ;;
      esac
    done <<<"$plan"
    if [ "${#packages[@]}" -gt 0 ]; then
      log "memory: python packages"
      note "Ставлю память по смыслу"
      # A venv with its own copy of Python, the kind Skoobi's script makes
      # and makes again: over one made of links that script stops.
      [ -L "$dir/venv/bin/python3" ] && rm -rf "$dir/venv"
      [ -x "$dir/venv/bin/python" ] ||
        python3 -c 'import sys, venv; venv.EnvBuilder(with_pip=True).create(sys.argv[1])' "$dir/venv"
      "$dir/venv/bin/python" -m pip --isolated install --only-binary=:all: --no-deps \
        --disable-pip-version-check "${packages[@]}"
    fi
  else
    log "memory: Skoobi's setup script has a new shape and downloads by itself"
  fi
  log "memory: Skoobi's own setup"
  python3 -B "$setup" --target "$dir"
}

# Starts the model the way Skoobi does and asks it once: prints the
# milliseconds of that cold start with one question, of three facts after it,
# and the megabytes of memory the model took at the most. Fails if the model
# does not answer, or does not put the matching fact first.
memory_probe() {
  timeout 180 python3 -I - "$1/venv/bin/python" "$2" "$1/model" <<'PROBE'
import json
import resource
import subprocess
import sys
import time

python, worker, model = sys.argv[1:4]
env = {
    "PATH": "/usr/bin:/bin",
    "PYTHONNOUSERSITE": "1",
    "HF_HUB_OFFLINE": "1",
    "TRANSFORMERS_OFFLINE": "1",
    "TOKENIZERS_PARALLELISM": "false",
}


def ask(child, kind, texts):
    child.stdin.write((json.dumps({"kind": kind, "texts": texts}) + "\n").encode())
    child.stdin.flush()
    vectors = json.loads(child.stdout.readline())["vectors"]
    if len(vectors) != len(texts) or any(len(v) != 384 for v in vectors):
        raise ValueError("vectors")
    return vectors


started = time.monotonic()
child = subprocess.Popen(
    [python, "-I", worker, "--model-dir", model],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
query = ask(child, "query", ["у кого можно взять запасной ключ от квартиры"])
cold = time.monotonic() - started
started = time.monotonic()
facts = ask(child, "passage", [
    "Дубликат ключей от дома лежит у соседки с пятого этажа.",
    "Машину нужно отвезти на техосмотр в марте.",
    "Любимый чай владельца — зелёный с жасмином.",
])
warm = time.monotonic() - started
child.stdin.close()
child.wait(timeout=30)
close = [sum(a * b for a, b in zip(query[0], fact)) for fact in facts]
if close[0] <= max(close[1:]):
    raise ValueError("ranking")
peak = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss // 1024
print(int(cold * 1000), int(warm * 1000), peak)
PROBE
}

semantic_memory() {
  local setup="$APP/scripts/setup-memory-embeddings.py"
  local worker="$APP/scripts/memory-embedding-worker.py"
  local dir="$KIT/memory" choice="$KIT/memory.choice"
  if [ ! -f "$setup" ] || [ ! -f "$worker" ]; then
    log "this Skoobi has no search by meaning to set up"
    return 0
  fi
  # Anything but what this script wrote there itself is the owner's choice.
  local mine current
  mine="$(cut -d' ' -f1 "$choice" 2>/dev/null || true)"
  current="$(env_value SKOOBI_MEMORY_SEMANTIC)"
  if [ -n "$current" ] && [ "$current" != "$mine" ]; then
    log "search by meaning: the owner's setting stays ($current)"
    return 0
  fi
  local stamp
  stamp="$(cat "$setup" "$worker" | sha256sum | cut -d' ' -f1)"
  if [ "$(cat "$dir/ready" 2>/dev/null)" = "$stamp" ] && [ -s "$choice" ]; then
    log "search by meaning is set up: $(cat "$choice")"
    if [ "$mine" = local-e5 ]; then
      set_env SKOOBI_MEMORY_EMBEDDINGS_DIR "$dir"
      set_env SKOOBI_MEMORY_SEMANTIC local-e5
    fi
    return 0
  fi

  # The model takes 1.1 GB of memory while it works and 650 MB of storage: for
  # devices sold with 4 GB of memory or more.
  local total_mb free_mb
  total_mb="$(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo 2>/dev/null || true)"
  free_mb="$(df -Pm "$KIT" 2>/dev/null | awk 'NR == 2 { print $4 }' || true)"
  # The app shows the owner the first two words of what is written here.
  if [ "${total_mb:-0}" -lt 3400 ]; then
    log "search by meaning: left off, the device has ${total_mb:-?} MB of memory"
    echo "off memory ${total_mb:-0}" > "$choice"
    return 0
  fi
  case "$free_mb" in
    '' | *[!0-9]*) ;;
    *)
      if [ "$free_mb" -lt 1500 ]; then
        log "search by meaning: left off, only $free_mb MB of storage is free"
        echo "off storage $free_mb" > "$choice"
        return 0
      fi ;;
  esac

  # Three tries across the app's retries; then it stays off until this script
  # or Skoobi's own setup changes, which is what a new version of the app or of
  # Skoobi brings. The rest of the abilities are not held up by it.
  local tries rc tried
  tried="$( { cat "$0" "$setup" "$worker" 2>/dev/null || true; } | sha256sum | cut -c1-16)"
  tries=0
  if [ "$(cut -d' ' -f2 "$dir.tries" 2>/dev/null || true)" = "$tried" ]; then
    tries="$(cut -d' ' -f1 "$dir.tries")"
  fi
  case "$tries" in '' | *[!0-9]*) tries=0 ;; esac
  if [ "$tries" -ge 3 ]; then
    log "search by meaning: left off, its setup failed $tries times"
    echo "off failed $tries" > "$choice"
    return 0
  fi
  log "search by meaning"
  set +e
  (
    set -e
    install_memory "$dir" "$setup"
    note "Проверяю, как быстро это устройство ищет по смыслу"
    # The first start reads the model from storage; the second is what a
    # question usually meets.
    memory_probe "$dir" "$worker" > /dev/null
    memory_probe "$dir" "$worker" > "$dir/probe"
  )
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    echo "$(( tries + 1 )) $tried" > "$dir.tries"
    echo "search by meaning: the setup failed, try $(( tries + 1 )) of 3" >&2
    exit 1
  fi
  rm -f "$dir.tries"
  local cold warm peak
  read -r cold warm peak < "$dir/probe"
  rm -f "$dir/probe"
  log "search by meaning: $cold ms for a cold start with a question, $warm ms for three facts after it, $peak MB at the most"
  if [ "$cold" -le "$MEMORY_MAX_MS" ]; then
    set_env SKOOBI_MEMORY_EMBEDDINGS_DIR "$dir"
    set_env SKOOBI_MEMORY_SEMANTIC local-e5
    echo "local-e5 $cold $warm $peak" > "$choice"
  else
    if [ "$current" = local-e5 ]; then
      set_env SKOOBI_MEMORY_SEMANTIC off
    fi
    echo "off $cold $warm $peak" > "$choice"
    log "search by meaning: too slow here, Skoobi goes on searching by words"
  fi
  echo "$stamp" > "$dir/ready"
}

# Tells Skoobi about its tools: the text the app gave the owner's chat at setup
# is replaced by this version's. A text somebody else wrote is left alone.
owner_prompt() {
  local db="$INSTANCE/store/messages.db" text=/opt/skoobi/owner-prompt.txt
  [ -f "$db" ] && [ -s "$text" ] || return 0
  log "owner prompt"
  sqlite3 "$db" <<SQL
.timeout 10000
UPDATE registered_groups
SET agent_config = json_set(agent_config, '\$.systemPrompt',
  trim(CAST(readfile('$text') AS TEXT), char(10)))
WHERE is_main = 1 AND json_valid(agent_config)
  AND json_extract(agent_config, '\$.systemPrompt')
    LIKE 'Ты работаешь в Ubuntu 24.04 через proot внутри Android-приложения Skoobi%'
  AND json_extract(agent_config, '\$.systemPrompt')
    <> trim(CAST(readfile('$text') AS TEXT), char(10));
SELECT 'owner prompts refreshed: ' || changes();
SQL
}

install_voice
install_fallback
semantic_memory
owner_prompt

log "web search"
set_env SKOOBI_CODEX_WEB_SEARCH_ENABLED true

log "ABILITIES_DONE"
