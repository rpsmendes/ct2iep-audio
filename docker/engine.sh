#!/bin/sh
# Audio engine: jackd (main card) + optional zita bridges + mod-host.
# If jackd or the FTDX bridge dies, the container exits and Docker restarts it.
# Output bridges chosen in the UI (Card tab -> data/engine/outputs.txt) are
# started/stopped here and simply retried if their card is missing.
# When the UI installs/removes plugin packages it writes /data/lv2/.rescan:
# mod-host is restarted (JACK keeps running) to load the new plugins.
set -eu

: "${AUDIO_CARD:?Set AUDIO_CARD in .env (see 'aplay -l' on the host)}"
RATE="${RATE:-48000}"
PERIOD="${PERIOD:-128}"
NPERIODS="${NPERIODS:-2}"
JACK_PRIO="${JACK_PRIO:-80}"
JACK_EXTRA="${JACK_EXTRA:-}"
RESCAN_FILE="${RESCAN_FILE:-/data/lv2/.rescan}"
ENGINE_DIR="${ENGINE_DIR:-/data/engine}"
OUT_FILE="$ENGINE_DIR/outputs.txt"
BRIDGE_DIR=/tmp/bridges
mkdir -p "$ENGINE_DIR" "$BRIDGE_DIR"

echo "[engine] jackd on hw:${AUDIO_CARD} ${RATE} Hz, ${PERIOD}x${NPERIODS}"
# shellcheck disable=SC2086
jackd -R -P "${JACK_PRIO}" -t 5000 -d alsa -d "hw:${AUDIO_CARD}" \
      -r "${RATE}" -p "${PERIOD}" -n "${NPERIODS}" ${JACK_EXTRA} &
JACK_PID=$!

# wait until JACK is ready
i=0
until jack_lsp >/dev/null 2>&1; do
    i=$((i+1)); [ $i -gt 50 ] && { echo "[engine] jackd did not start"; exit 1; }
    kill -0 "$JACK_PID" 2>/dev/null || { echo "[engine] jackd exited"; exit 1; }
    sleep 0.2
done
echo "[engine] JACK ready"

PIDS="$JACK_PID"

# Optional bridge to the FTDX-101D USB card (independent clock; zita does
# adaptive resampling). Ports: ftdx_out:playback_N / ftdx_in:capture_N
if [ -n "${FTDX_CARD:-}" ]; then
    case "${FTDX_DIR:-playback}" in
        playback|both)
            zita-j2a -j ftdx_out -d "hw:${FTDX_CARD}" -r "${RATE}" -p 256 -n 3 -c 2 &
            PIDS="$PIDS $!";;
    esac
    case "${FTDX_DIR:-playback}" in
        capture|both)
            zita-a2j -j ftdx_in -d "hw:${FTDX_CARD}" -r "${RATE}" -p 256 -n 3 -c 2 &
            PIDS="$PIDS $!";;
    esac
fi

start_modhost() {
    mod-host -n -p 5555 -f 5556 &
    MH_PID=$!
    echo "[engine] mod-host listening on 5555/5556"
}

# Live spectrum and phrase loop for the UI (engine/spectrum.c). Optional: if it
# is missing or dies the audio goes on without it (it is retried every 10 s).
SPEC_PID=""; SPEC_TRY=0
keep_spectrum() {
    command -v ct2iep-spectrum >/dev/null || return 0
    [ -n "$SPEC_PID" ] && kill -0 "$SPEC_PID" 2>/dev/null && return 0
    [ $(($(date +%s) - SPEC_TRY)) -lt 10 ] && return 0
    SPEC_TRY=$(date +%s)
    ct2iep-spectrum 5557 "$ENGINE_DIR/phrase.wav" &
    SPEC_PID=$!
}

mtime() { stat -c %Y "$1" 2>/dev/null || echo 0; }

# Output bridges: one zita-j2a per "CARD DEVICE" line of outputs.txt that is
# not JACK's own device (AUDIO_CARD, 0). JACK client name: out_CARD_DEVICE.
# "ZEUS 0" is virtual: app/zeus_tci.py (JACK client out_ZEUS_0) sends the audio
# to Zeus (Square SDR) as TCI TX audio instead of a sound card. "WF9700 0" is
# virtual too: app/wfweb_tx.py sends it to the IC-9700 through its wfweb (LAN).
running() { [ -f "$1" ] && kill -0 "$(cat "$1")" 2>/dev/null; }
sync_bridges() {
    wanted=""
    if [ -f "$OUT_FILE" ]; then
        while read -r card dev _rest; do
            [ -n "$card" ] || continue
            dev="${dev:-0}"
            case "$card$dev" in *[!A-Za-z0-9_-]*) continue;; esac
            [ "$card" = "$AUDIO_CARD" ] && [ "$dev" = 0 ] && continue
            name="out_${card}_${dev}"
            wanted="$wanted $name"
            running "$BRIDGE_DIR/$name.pid" && continue
            # (re)start, at most every 10 s (e.g. card unplugged)
            now=$(date +%s); last=$(cat "$BRIDGE_DIR/$name.try" 2>/dev/null || echo 0)
            [ $((now - last)) -lt 10 ] && continue
            echo "$now" > "$BRIDGE_DIR/$name.try"
            rm -f "$BRIDGE_DIR/$name.state"
            if [ "$card" = ZEUS ]; then
                # virtual output: TX audio to Zeus (Square SDR) over TCI, see app/zeus_tci.py
                echo "[engine] output bridge $name -> Zeus TCI ${ZEUS_TCI_URL:-ws://zeus:40001}"
                python3 -u /app/zeus_tci.py "$name" "$BRIDGE_DIR/$name.state" \
                    > "$BRIDGE_DIR/$name.log" 2>&1 &
            elif [ "$card" = WF9700 ]; then
                # virtual output: TX audio to the IC-9700 through its wfweb, see app/wfweb_tx.py
                echo "[engine] output bridge $name -> wfweb (IC-9700)"
                python3 -u /app/wfweb_tx.py "$name" "$BRIDGE_DIR/$name.state" \
                    > "$BRIDGE_DIR/$name.log" 2>&1 &
            else
                echo "[engine] output bridge $name -> hw:$card,$dev"
                zita-j2a -j "$name" -d "hw:$card,$dev" -r "$RATE" -p 256 -n 3 -c 2 \
                    > "$BRIDGE_DIR/$name.log" 2>&1 &
            fi
            echo $! > "$BRIDGE_DIR/$name.pid"
        done < "$OUT_FILE"
    fi
    for pidf in "$BRIDGE_DIR"/*.pid; do
        [ -f "$pidf" ] || continue
        name=$(basename "$pidf" .pid)
        case " $wanted " in
            *" $name "*) ;;
            *) kill "$(cat "$pidf")" 2>/dev/null || true
               rm -f "$pidf" "$BRIDGE_DIR/$name.try"
               echo "[engine] output bridge $name stopped";;
        esac
    done
    # status for the web UI
    for name in $wanted; do
        if running "$BRIDGE_DIR/$name.pid"; then
            # the Zeus and wfweb clients report their own state (connected or not)
            echo "$name $(head -n 1 "$BRIDGE_DIR/$name.state" 2>/dev/null || echo running)"
        else echo "$name failed $(grep -v '^$' "$BRIDGE_DIR/$name.log" 2>/dev/null | tail -n 1)"; fi
    done > "$ENGINE_DIR/bridges.status.tmp" && mv "$ENGINE_DIR/bridges.status.tmp" "$ENGINE_DIR/bridges.status"
}

start_modhost
LAST_RESCAN=$(mtime "$RESCAN_FILE")

while :; do
    for p in $PIDS; do
        kill -0 "$p" 2>/dev/null || { echo "[engine] process $p exited"; kill $PIDS $MH_PID 2>/dev/null || true; exit 1; }
    done
    kill -0 "$MH_PID" 2>/dev/null || { echo "[engine] mod-host exited"; kill $PIDS 2>/dev/null || true; exit 1; }
    NOW=$(mtime "$RESCAN_FILE")
    if [ "$NOW" != "$LAST_RESCAN" ]; then
        LAST_RESCAN=$NOW
        echo "[engine] plugins changed: restarting mod-host"
        kill "$MH_PID" 2>/dev/null || true
        wait "$MH_PID" 2>/dev/null || true
        start_modhost
    fi
    sync_bridges || true
    keep_spectrum || true
    sleep 2
done
