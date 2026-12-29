#!/usr/bin/env python3
"""JACK -> wfweb (IC-9700 over LAN) TX audio.

Started by engine.sh for the virtual output "WF9700 0", only while it is ticked
in the UI (Card tab -> Output). It is a JACK client called out_WF9700_0 with the
same ports as a zita output bridge (playback_1, playback_2). The left channel
(the chain is mono) goes to wfweb exactly as the microphone of a browser would:
  - {"cmd":"enableMic","value":true}: wfweb sets the radio's DATA OFF MOD to LAN
    (and restores the previous input when this client leaves);
  - binary frames, 20 ms: 03 00 <seq u16 LE> 00 00 <PCM int16 LE mono>, at the
    sample rate of wfweb's LAN audio (48000 by default).

The bridge never keys the radio: PTT stays in wfweb. When the output is unticked
engine.sh ends this process (SIGTERM): the mic is released and nothing more is sent.

wfweb has one mic path for every client. Another client that ends its own mic,
TUNE or FT8 also puts DATA OFF MOD back, so enableMic is repeated at key-down,
just after key-up and every REASSERT_S while receiving.

Status for the UI: one line in <state file>, "running", "starting ..." or
"failed <reason>"; engine.sh copies it into bridges.status.
"""
import asyncio
import json
import os
import signal
import struct
import sys
import time

import aiohttp
import numpy as np

NAME = sys.argv[1] if len(sys.argv) > 1 else "out_WF9700_0"
STATE = sys.argv[2] if len(sys.argv) > 2 else f"/tmp/bridges/{NAME}.state"
URL = os.environ.get("IC9700_WFWEB_URL", "").strip() or "https://192.168.1.187:3030"
RATE = 48000
BLOCK = 960                       # 20 ms at 48 kHz
RATES = (48000, 24000, 16000, 12000, 8000)   # wfweb LAN rates 48 kHz divides into
RETRY_S = 3
REASSERT_S = 30
MAX_LAG = RATE // 5               # after a network stall drop audio older than 200 ms


def ws_url(url):
    """The address of the page is accepted too: https:// -> wss://."""
    for a, b in (("https://", "wss://"), ("http://", "ws://")):
        if url.startswith(a):
            return b + url[len(a):]
    return url


class Decimator:
    """48 kHz -> 48 kHz / n, low-pass FIR with state kept between blocks."""

    def __init__(self, n):
        self.n = n
        if n > 1:
            taps = 32 * n + 1
            t = np.arange(taps) - (taps - 1) / 2
            fc = 0.45 / n                          # cycles per sample: 90 % of the new Nyquist
            h = 2 * fc * np.sinc(2 * fc * t) * np.blackman(taps)
            self.h = (h / h.sum()).astype(np.float32)
            self.tail = np.zeros(taps - 1, dtype=np.float32)

    def __call__(self, x):
        if self.n == 1:
            return x
        buf = np.concatenate((self.tail, x))
        self.tail = buf[-len(self.tail):]
        return np.convolve(buf, self.h, "valid")[::self.n]   # BLOCK is a multiple of n


def frame(seq, samples):
    pcm = np.rint(np.clip(samples, -1.0, 1.0) * 32767).astype("<i2")
    return struct.pack("<BBHH", 3, 0, seq & 0xFFFF, 0) + pcm.tobytes()


class Radio:
    """What wfweb says about the radio (status, rigInfo, lanStatus, updates...)."""

    def __init__(self):
        self.tx_audio = self.is_lan = self.lan_up = self.keyed = False
        self.rate = 0
        self.refused = ""
        self.edge = asyncio.Event()                # key-down or key-up

    def feed(self, m):
        kind = m.get("type")
        if kind == "authRequired":
            self.refused = "wfweb asks for a login (Shared Station), not supported here"
        elif kind == "denied":
            self.refused = "wfweb refused the TX audio"
        self.tx_audio = bool(m.get("txAudioAvailable", self.tx_audio))
        self.is_lan = bool(m.get("isLan", self.is_lan))
        self.lan_up = bool(m.get("lanConnected", self.lan_up))
        rate = m.get("audioSampleRate") or (m.get("sampleRate") if kind == "audioAvailable" else 0)
        if rate:
            self.rate = int(rate)
        if "transmitting" in m and bool(m["transmitting"]) != self.keyed:
            self.keyed = not self.keyed
            self.edge.set()

    def problem(self):
        """Why audio cannot be sent now, or "" when it can."""
        if self.refused:
            return self.refused
        if not self.tx_audio or not self.rate or (self.is_lan and not self.lan_up):
            return "wfweb is up but the IC-9700 is not connected to it (radio off?)"
        if self.rate not in RATES:
            return f"wfweb LAN audio at {self.rate} Hz is not supported (use 48000, 24000, 16000 or 8000)"
        return ""


_last_state = None


def set_state(text):
    global _last_state
    if text == _last_state:
        return
    _last_state = text
    try:
        tmp = STATE + ".tmp"
        with open(tmp, "w") as f:
            f.write(text + "\n")
        os.replace(tmp, STATE)
    except OSError:
        pass
    print(f"[wfweb-tx] {text}", flush=True)


async def listen(ws, radio):
    async for msg in ws:
        if msg.type == aiohttp.WSMsgType.TEXT:     # binary = spectrum, not used
            try:
                m = json.loads(msg.data)
            except ValueError:
                continue
            if isinstance(m, dict):
                radio.feed(m)


async def send_audio(ws, rb, radio):
    """Until the connection ends: mic on and audio out while the radio is there."""
    mic, seq, dec, enable_at = False, 0, None, 0.0

    async def enable(on):
        await asyncio.wait_for(ws.send_str(json.dumps({"cmd": "enableMic", "value": on})), 2)

    reader = asyncio.create_task(listen(ws, radio))
    grace = time.monotonic() + 2                   # wfweb's first messages say what is there
    try:
        while not reader.done():
            why = radio.problem()
            if why:
                mic = False
                rb.read(rb.read_space)
                if radio.refused or time.monotonic() > grace:
                    set_state(f"failed {why}")
                await asyncio.sleep(0.1)
                continue
            now = time.monotonic()
            if radio.edge.is_set():
                radio.edge.clear()
                # key-down: now. Key-up: after the other client's own "mic off"
                enable_at = now if radio.keyed else now + 1
            if not mic or (now >= enable_at):
                await enable(True)
                enable_at = now + REASSERT_S if not radio.keyed else float("inf")
                if not mic:
                    mic, dec = True, Decimator(RATE // radio.rate)
                    rb.read(rb.read_space)         # start with fresh audio
                set_state("running")
            if dec.n != RATE // radio.rate:
                dec = Decimator(RATE // radio.rate)
            lag = rb.read_space // 4
            if lag > MAX_LAG:
                rb.read((lag - BLOCK) * 4)
            while rb.read_space >= BLOCK * 4:
                x = np.frombuffer(rb.read(BLOCK * 4), dtype="<f4")
                await asyncio.wait_for(ws.send_bytes(frame(seq, dec(x))), 2)
                seq += 1
            await asyncio.sleep(0.005)
    finally:
        reader.cancel()
        if mic and not ws.closed:                  # give DATA OFF MOD back
            try:
                await asyncio.wait_for(enable(False), 0.5)
            except (OSError, asyncio.TimeoutError, aiohttp.ClientError):
                pass


async def pump(rb):
    url = ws_url(URL)
    while True:
        why = f"wfweb closed the connection ({url})"
        try:
            timeout = aiohttp.ClientTimeout(total=None, sock_connect=5)
            async with aiohttp.ClientSession(timeout=timeout) as http:
                # ssl=False: wfweb has a self-signed certificate (LAN only)
                async with http.ws_connect(url, ssl=False, heartbeat=5, max_msg_size=0) as ws:
                    radio = Radio()
                    await send_audio(ws, rb, radio)
                    why = radio.refused or why
        except (aiohttp.ClientError, OSError, asyncio.TimeoutError) as e:
            why = f"wfweb not reachable at {url}: {e.__class__.__name__}"
        set_state(f"failed {why}")
        t_end = time.monotonic() + RETRY_S
        while time.monotonic() < t_end:            # keep the ring empty, retry
            rb.read(rb.read_space)
            await asyncio.sleep(0.1)


async def run(rb):
    task = asyncio.create_task(pump(rb))
    loop = asyncio.get_running_loop()
    for s in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(s, task.cancel)
    try:
        await task
    except asyncio.CancelledError:
        print("[wfweb-tx] stopped", flush=True)


def main():
    import jack
    try:
        client = jack.Client(NAME, no_start_server=True)
    except jack.JackError as e:
        set_state(f"failed JACK: {e}")
        sys.exit(1)
    if client.samplerate != RATE:
        set_state(f"failed JACK runs at {client.samplerate} Hz, this output needs {RATE} Hz")
        sys.exit(1)
    left = client.inports.register("playback_1")
    client.inports.register("playback_2")          # accepted, not sent (mono chain)
    rb = jack.RingBuffer(4 * RATE)                 # 1 s of float32

    @client.set_process_callback
    def process(frames):                           # JACK RT thread: copy only
        rb.write(left.get_buffer())

    set_state(f"starting connecting to {ws_url(URL)}")
    with client:
        asyncio.run(run(rb))


if __name__ == "__main__":
    main()
