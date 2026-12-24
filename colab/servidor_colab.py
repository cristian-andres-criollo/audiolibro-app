#!/usr/bin/env python3
"""Voz clonada en vivo: la app de Audiolibro le pide cada frase a este servidor y la escucha al momento.

Corre en Colab (o en cualquier PC con GPU). Carga Chatterbox con tu voz, abre un túnel de Cloudflare
(gratis, sin cuenta) y avisa la dirección a la app por ntfy. Cada frase queda guardada en Drive, así que
volver a escucharla no gasta GPU.

    python3 servidor_colab.py --voz mi_voz.ogg --tema audiolibro-xxxx [--simular]
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import queue
import re
import secrets
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
import audiolibro_colab as ac  # noqa: E402

CLOUDFLARED = "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64"
MAX_TEXT = 600


def wav_bytes(wav: np.ndarray, sr: int) -> bytes:
    """WAV PCM de 16 bits, mono (lo más simple de reproducir en el celular)."""
    pcm = (np.clip(wav, -1, 1) * 32767).astype("<i2").tobytes()
    head = b"RIFF" + (36 + len(pcm)).to_bytes(4, "little") + b"WAVEfmt " + (16).to_bytes(4, "little")
    head += (1).to_bytes(2, "little") + (1).to_bytes(2, "little") + sr.to_bytes(4, "little")
    head += (sr * 2).to_bytes(4, "little") + (2).to_bytes(2, "little") + (16).to_bytes(2, "little")
    return head + b"data" + len(pcm).to_bytes(4, "little") + pcm


class Voces:
    """Varias copias del modelo en la GPU; cada pedido toma la que esté libre."""

    def __init__(self, args, voice_wav: Path, dialog_wav: Path | None = None):
        self.args = args
        self.pool: queue.Queue = queue.Queue()
        self.sr = ac.SR
        for i in range(args.instancias):
            print(f"Cargando la voz ({i + 1} de {args.instancias})…", flush=True)
            tts = ac.FakeTTS() if args.simular else ac.ChatterboxVoice(
                args.modelo, voice_wav, args.exageracion, args.cfg, args.temperatura, dialog_wav)
            self.sr = tts.sr
            self.pool.put(tts)
        h = hashlib.sha1(voice_wav.read_bytes()).hexdigest()[:10]
        self.dialog = dialog_wav is not None
        if dialog_wav:
            h += "|v" + hashlib.sha1(dialog_wav.read_bytes()).hexdigest()[:10]
        self.key = f"vivo|{args.modelo}|{h}|{args.exageracion}|{args.cfg}|{args.temperatura}|{args.dialogos}|{args.simular}"
        self.cache = Path(args.cache)
        self.cache.mkdir(parents=True, exist_ok=True)
        self.hechas = 0
        self.segundos = 0.0

    def frase(self, texto: str) -> bytes:
        speech = ac.to_speech(texto)
        dialogo = bool(ac.DIALOG_START.match(texto)) and self.args.dialogos > 0
        clave = hashlib.sha1(f"{self.key}|{speech}".encode()).hexdigest()
        archivo = self.cache / f"{clave}.wav"
        if archivo.exists():
            return archivo.read_bytes()
        if not re.search(r"\w", speech):
            wav = np.zeros(int(self.sr * 0.3), dtype=np.float32)
        else:
            tts = self.pool.get()
            try:
                t = time.time()
                exag = min(1.0, self.args.exageracion + self.args.dialogos) if dialogo else None
                es_dialogo = bool(ac.DIALOG_START.match(texto))
                wav = ac.synth_chunk(tts, speech, int(clave[:8], 16) % 100000, exag, 1 if self.dialog and es_dialogo else 0)
                wav = ac.level(wav, self.sr)
                self.hechas += 1
                self.segundos += time.time() - t
            finally:
                self.pool.put(tts)
            # Una pausa corta antes y después: así las frases no quedan pegadas.
            wav = np.concatenate([np.zeros(int(self.sr * 0.08), np.float32), wav,
                                  np.zeros(int(self.sr * (0.45 if speech.endswith((".", "!", "?", "…")) else 0.25)), np.float32)])
        data = wav_bytes(wav, self.sr)
        tmp = archivo.with_suffix(".tmp")
        tmp.write_bytes(data)
        os.replace(tmp, archivo)
        return data


def make_handler(voces: Voces, clave: str, nombre: str):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):  # sin ruido en la celda
            pass

        def _cors(self):
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Clave")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

        def _send(self, code: int, body: bytes, ctype: str):
            self.send_response(code)
            self._cors()
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _ok_clave(self) -> bool:
            if secrets.compare_digest(self.headers.get("X-Clave", ""), clave):
                return True
            self._send(401, b'{"error":"clave"}', "application/json")
            return False

        def do_OPTIONS(self):
            self._send(204, b"", "text/plain")

        def do_GET(self):
            if self.path.startswith("/estado"):
                if not self._ok_clave():
                    return
                vel = voces.segundos / voces.hechas if voces.hechas else None
                body = json.dumps({"listo": True, "voz": nombre, "modelo": voces.args.modelo,
                                   "instancias": voces.args.instancias, "frases": voces.hechas,
                                   "segundos_por_frase": vel}).encode()
                self._send(200, body, "application/json")
            else:
                self._send(404, b"", "text/plain")

        def do_POST(self):
            if not self.path.startswith("/frase"):
                self._send(404, b"", "text/plain")
                return
            if not self._ok_clave():
                return
            try:
                n = int(self.headers.get("Content-Length", "0"))
                texto = json.loads(self.rfile.read(min(n, 64 * 1024)) or b"{}").get("texto", "")
            except Exception:  # noqa: BLE001
                self._send(400, b'{"error":"json"}', "application/json")
                return
            texto = str(texto).strip()[:MAX_TEXT]
            try:
                self._send(200, voces.frase(texto), "audio/wav")
            except Exception as e:  # noqa: BLE001
                print("Error generando:", e, flush=True)
                self._send(500, json.dumps({"error": str(e)[:200]}).encode(), "application/json")

    return Handler


def tunel(puerto: int) -> tuple[subprocess.Popen, str]:
    """Abre un túnel de Cloudflare (gratis, sin cuenta) y devuelve su dirección https."""
    exe = Path("/content/cloudflared" if Path("/content").exists() else "cloudflared-bin")
    if not exe.exists():
        print("Descargando el túnel (cloudflared)…", flush=True)
        with urllib.request.urlopen(CLOUDFLARED, timeout=120) as r, open(exe, "wb") as f:
            shutil.copyfileobj(r, f)
        exe.chmod(0o755)
    p = subprocess.Popen([str(exe), "tunnel", "--no-autoupdate", "--url", f"http://127.0.0.1:{puerto}"],
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    fin = time.time() + 60
    url = ""
    assert p.stdout
    while time.time() < fin and not url:
        line = p.stdout.readline()
        if not line:
            if p.poll() is not None:
                break
            continue
        m = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", line)
        if m:
            url = m.group(0)
    if not url:
        raise SystemExit("❌ No se pudo abrir el túnel de Cloudflare. Vuelve a ejecutar la celda.")
    # El resto de la salida se descarta en otro hilo para que el túnel no se trabe.
    threading.Thread(target=lambda: [None for _ in p.stdout], daemon=True).start()
    return p, url


def avisar(tema: str, url: str, clave: str, nombre: str) -> None:
    body = json.dumps({"audiolibro": "servidor", "url": url, "clave": clave, "voz": nombre}).encode()
    req = urllib.request.Request("https://ntfy.sh/" + tema, data=body, method="POST",
                                 headers={"Title": f"Voz en vivo lista: {nombre}", "Tags": "headphones",
                                          "Priority": "2"})
    urllib.request.urlopen(req, timeout=15)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--voz", required=True)
    ap.add_argument("--nombre-voz", default="Voz clonada")
    ap.add_argument("--tema", default="", help="tema de ntfy que puso en la app (la app encuentra sola el servidor)")
    ap.add_argument("--modelo", choices=["latam", "v3"], default="v3")
    ap.add_argument("--exageracion", type=float, default=0.5)
    ap.add_argument("--cfg", type=float, default=0.5)
    ap.add_argument("--temperatura", type=float, default=0.8)
    ap.add_argument("--dialogos", type=float, default=0.15)
    ap.add_argument("--voz-dialogos", default="", help="otra muestra de voz para los diálogos")
    ap.add_argument("--diccionario", default="")
    ap.add_argument("--instancias", type=int, default=2, help="copias del modelo atendiendo a la vez")
    ap.add_argument("--cache", default="vivo_cache")
    ap.add_argument("--puerto", type=int, default=8765)
    ap.add_argument("--sin-tunel", action="store_true", help="solo en esta red (para probar)")
    ap.add_argument("--simular", action="store_true")
    args = ap.parse_args(argv)
    ac.load_lexicon(args.diccionario)

    work = Path(args.cache)
    work.mkdir(parents=True, exist_ok=True)
    voice_wav = ac.prepare_voice(Path(args.voz), work / "voz.wav")
    dialog_wav = ac.prepare_voice(Path(args.voz_dialogos), work / "voz_dialogos.wav") if args.voz_dialogos else None
    voces = Voces(args, voice_wav, dialog_wav)
    clave = secrets.token_urlsafe(18)
    server = ThreadingHTTPServer(("127.0.0.1" if not args.sin_tunel else "0.0.0.0", args.puerto),
                                 make_handler(voces, clave, args.nombre_voz))
    threading.Thread(target=server.serve_forever, daemon=True).start()

    if args.sin_tunel:
        url = f"http://127.0.0.1:{args.puerto}"
    else:
        _, url = tunel(args.puerto)
    codigo = f"{url}#{clave}"
    print("\n✅ Voz en vivo lista.", flush=True)
    if args.tema:
        try:
            avisar(args.tema, url, clave, args.nombre_voz)
            print("📱 La app la encuentra sola (tema de ntfy:", args.tema + ").")
        except Exception as e:  # noqa: BLE001
            print("No pude avisar por ntfy:", e)
    print("Si la app no la encuentra, pega este código en Ajustes → Voz de Colab:\n")
    print("   ", codigo, "\n", flush=True)
    print("Deja esta celda corriendo y la pestaña de Colab abierta mientras escuchas.", flush=True)
    try:
        ultimo = 0
        while True:
            time.sleep(30)
            if voces.hechas != ultimo:
                ultimo = voces.hechas
                print(f"   {voces.hechas} frases nuevas · {voces.segundos / voces.hechas:.1f} s por frase", flush=True)
    except KeyboardInterrupt:
        print("Servidor detenido.")
        server.shutdown()


if __name__ == "__main__":
    main()
