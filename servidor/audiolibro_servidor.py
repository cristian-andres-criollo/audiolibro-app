#!/usr/bin/env python3
"""Servidor casero de Audiolibro: graba libros con tu voz clonada, sin GPU.

La app (por Tailscale) le manda el texto de un libro; el servidor lo graba con Chatterbox frase por frase,
arma el paquete .audiolibro y la app lo descarga sola cuando está listo. También guarda la «voz del
celular» (la voz liviana entrenada con tu voz) para que la app la descargue.

    python3 audiolibro_servidor.py --datos ~/audiolibro-datos [--simular]

Todo lo que necesita queda en la carpeta de datos:
    config.json         clave, puerto, código de la app, ajustes de la voz
    voz/muestra.*       la muestra de tu voz (la app la sube)
    voz/celular.tar.bz2 la voz del celular (la sube quien la entrena)
    libros/<id>/        cada libro: texto, frases ya grabadas y el paquete final
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
import traceback
import urllib.request
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np

AQUI = Path(__file__).resolve().parent
for p in (AQUI, AQUI.parent / "colab"):
    if (p / "audiolibro_colab.py").exists():
        sys.path.insert(0, str(p))
        break
import audiolibro_colab as ac  # noqa: E402

VERSION = 1
ID_OK = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
AUDIO_EXT = {"audio/ogg": ".ogg", "audio/mpeg": ".mp3", "audio/mp4": ".m4a", "audio/x-m4a": ".m4a",
             "audio/aac": ".aac", "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/webm": ".webm",
             "audio/opus": ".opus", "audio/amr": ".amr", "audio/3gpp": ".3gp"}


def wav_bytes(wav: np.ndarray, sr: int) -> bytes:
    pcm = (np.clip(wav, -1, 1) * 32767).astype("<i2").tobytes()
    head = b"RIFF" + (36 + len(pcm)).to_bytes(4, "little") + b"WAVEfmt " + (16).to_bytes(4, "little")
    head += (1).to_bytes(2, "little") + (1).to_bytes(2, "little") + sr.to_bytes(4, "little")
    head += (sr * 2).to_bytes(4, "little") + (2).to_bytes(2, "little") + (16).to_bytes(2, "little")
    return head + b"data" + len(pcm).to_bytes(4, "little") + pcm


def leer_json(p: Path, default):
    try:
        return json.loads(p.read_text("utf-8"))
    except Exception:  # noqa: BLE001
        return default


def escribir_json(p: Path, data) -> None:
    tmp = p.with_suffix(p.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), "utf-8")
    os.replace(tmp, p)


def direccion_tailscale(puerto: int) -> str:
    """http://<IP de Tailscale>:puerto (o la IP de la red local si no hay Tailscale)."""
    try:
        ip = subprocess.run(["tailscale", "ip", "-4"], capture_output=True, text=True, timeout=10).stdout.split()
        if ip:
            return f"http://{ip[0]}:{puerto}"
    except Exception:  # noqa: BLE001
        pass
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))
        ip = s.getsockname()[0]
        s.close()
        return f"http://{ip}:{puerto}"
    except Exception:  # noqa: BLE001
        return f"http://127.0.0.1:{puerto}"


class Voz:
    """El modelo cargado una sola vez; libros y pruebas se turnan con un candado."""

    def __init__(self, datos: Path, cfg: dict, simular: bool):
        self.datos = datos
        self.cfg = cfg
        self.simular = simular
        self.lock = threading.Lock()
        self.tts = None
        self.hash = ""
        self.sr = ac.SR
        self.audio_s = 0.0   # segundos de audio generados
        self.calc_s = 0.0    # segundos que tardó
        self.error = ""

    @property
    def muestra(self) -> Path | None:
        found = sorted((self.datos / "voz").glob("muestra.*"))
        return found[0] if found else None

    def preparar(self) -> bool:
        """Carga (o recarga si cambió la muestra) el modelo. Devuelve False si no hay muestra."""
        m = self.muestra
        if not m:
            return False
        h = hashlib.sha1(m.read_bytes()).hexdigest()[:10]
        if self.tts is not None and h == self.hash:
            return True
        wav = ac.prepare_voice(m, self.datos / "voz" / "voz.wav")
        print("Cargando la voz…", flush=True)
        self.tts = ac.FakeTTS() if self.simular else ac.ChatterboxVoice(
            self.cfg.get("modelo", "v3"), wav, self.cfg.get("exageracion", 0.5),
            self.cfg.get("cfg", 0.5), self.cfg.get("temperatura", 0.8))
        self.sr = self.tts.sr
        self.hash = h
        self.error = ""
        print("Voz lista.", flush=True)
        return True

    def clave_frase(self, speech: str, dialogo: bool) -> str:
        c = self.cfg
        extra = f"|d{c.get('dialogos', 0.15)}" if dialogo else ""
        base = f"{c.get('modelo', 'v3')}|{self.hash}|{c.get('exageracion', 0.5)}|{c.get('cfg', 0.5)}|{c.get('temperatura', 0.8)}|{self.simular}"
        return hashlib.sha1(f"{base}{extra}|{speech}".encode()).hexdigest()

    def decir(self, speech: str, dialogo: bool) -> np.ndarray:
        with self.lock:
            if not self.preparar():
                raise RuntimeError("todavía no hay muestra de voz")
            c = self.cfg
            exag = min(1.0, c.get("exageracion", 0.5) + c.get("dialogos", 0.15)) if dialogo and c.get("dialogos", 0.15) > 0 else None
            t = time.time()
            wav = ac.synth_chunk(self.tts, speech, int(self.clave_frase(speech, dialogo)[:6], 16), exag)
            self.calc_s += time.time() - t
            self.audio_s += len(wav) / self.sr
            return wav

    @property
    def velocidad(self) -> float | None:
        """Segundos de audio por segundo de cálculo (1 = tiempo real)."""
        return round(self.audio_s / self.calc_s, 3) if self.calc_s > 5 else None


class Libros:
    """Cola de libros. Lo hecho queda en disco: si el servidor se reinicia, sigue donde iba."""

    def __init__(self, datos: Path, voz: Voz):
        self.dir = datos / "libros"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.voz = voz
        self.cambio = threading.Event()
        self.actual = ""
        threading.Thread(target=self._trabajar, daemon=True).start()

    def estado(self, lid: str) -> dict:
        return leer_json(self.dir / lid / "estado.json", {})

    def _guardar_estado(self, lid: str, **kw) -> dict:
        st = {**self.estado(lid), **kw}
        escribir_json(self.dir / lid / "estado.json", st)
        return st

    def lista(self) -> list[dict]:
        out = []
        for d in self.dir.iterdir():
            if d.is_dir() and (d / "estado.json").exists():
                st = self.estado(d.name)
                st["id"] = d.name
                out.append(st)
        return sorted(out, key=lambda s: s.get("pedido", 0))

    def agregar(self, data: dict) -> dict:
        lid = str(data.get("id", ""))
        if not ID_OK.match(lid):
            raise ValueError("id inválido")
        chunks = data.get("chunks") or []
        if not isinstance(chunks, list) or not chunks:
            raise ValueError("el libro no trae frases")
        d = self.dir / lid
        d.mkdir(exist_ok=True)
        libro = {
            "titulo": str(data.get("titulo", "Libro"))[:200],
            "autor": str(data.get("autor", ""))[:200],
            "chunks": [{"text": str(c.get("text", "")), "speech": str(c.get("speech") or c.get("text", ""))} for c in chunks],
            "sections": [{"title": str(s.get("title", "")), "chunk": int(s.get("chunk", 0)), "level": int(s.get("level", 0))}
                         for s in (data.get("sections") or [])],
        }
        escribir_json(d / "libro.json", libro)
        (d / "paquete.zip").unlink(missing_ok=True)
        total = sum(len(c["speech"]) for c in libro["chunks"])
        st = self._guardar_estado(lid, titulo=libro["titulo"], estado="en_cola", hecho=0, total=total,
                                  frases=len(libro["chunks"]), pedido=time.time(), error="")
        self.cambio.set()
        return {**st, "id": lid}

    def borrar(self, lid: str) -> None:
        if ID_OK.match(lid):
            shutil.rmtree(self.dir / lid, ignore_errors=True)

    # ─────────── trabajo en segundo plano ───────────

    def _trabajar(self):
        while True:
            pend = [s for s in self.lista() if s.get("estado") in ("en_cola", "grabando")]
            if not pend or not self.voz.muestra:
                self.cambio.wait(30)
                self.cambio.clear()
                continue
            lid = pend[0]["id"]
            self.actual = lid
            try:
                self._grabar(lid)
            except Exception as e:  # noqa: BLE001
                traceback.print_exc()
                self._guardar_estado(lid, estado="error", error=str(e)[:300])
            finally:
                self.actual = ""

    def _grabar(self, lid: str):
        import soundfile as sf

        d = self.dir / lid
        libro = leer_json(d / "libro.json", None)
        if not libro:
            raise RuntimeError("faltan los datos del libro")
        cache = d / "frases"
        cache.mkdir(exist_ok=True)
        chunks = []
        heads = {s["chunk"] for s in libro["sections"]}
        for i, c in enumerate(libro["chunks"]):
            speech = ac.to_speech(c["speech"]) if c["speech"] == c["text"] else c["speech"]
            pause = 0.8 if i in heads or (i + 1) in heads else (0.4 if c["text"].rstrip().endswith((".", "!", "?", "…", "»", '"')) else 0.15)
            chunks.append(ac.Chunk(c["text"], speech, pause, i, bool(ac.DIALOG_START.match(c["text"]))))
        total = sum(len(c.speech) for c in chunks)
        self._guardar_estado(lid, estado="grabando", total=total, empezo=self.estado(lid).get("empezo") or time.time())
        hecho = 0
        with self.voz.lock:
            self.voz.preparar()
        for i, c in enumerate(chunks):
            st = self.estado(lid)
            if not st:  # lo borraron desde la app
                return
            if not re.search(r"\w", c.speech):
                continue
            cf = cache / (self.voz.clave_frase(c.speech, c.dialog)[:20] + ".flac")
            if not cf.exists():
                wav = self.voz.decir(c.speech, c.dialog)
                tmp = cf.with_suffix(".tmp")
                sf.write(tmp, np.clip(wav, -1, 1), self.voz.sr, format="FLAC", subtype="PCM_16")
                os.replace(tmp, cf)
            hecho += len(c.speech)
            if i % 5 == 0:
                self._guardar_estado(lid, hecho=hecho, velocidad=self.voz.velocidad)
        self._guardar_estado(lid, estado="armando", hecho=total)
        self._armar(lid, libro, chunks, cache)
        shutil.rmtree(cache, ignore_errors=True)
        self._guardar_estado(lid, estado="listo", termino=time.time(),
                             bytes=(d / "paquete.zip").stat().st_size)
        avisar_listo(self.voz.cfg, libro["titulo"])

    def _armar(self, lid: str, libro: dict, chunks: list, cache: Path):
        import soundfile as sf

        d = self.dir / lid
        sr = self.voz.sr
        sections = libro["sections"] or [{"title": "Inicio", "chunk": 0, "level": 0}]
        groups = ac.file_groups(sections, chunks)
        audio_dir = d / "audio"
        audio_dir.mkdir(exist_ok=True)
        files, timeline = [], {}
        for gi, (a, b) in enumerate(groups):
            pieces, pos = [], 0
            for i in range(a, b):
                c = chunks[i]
                cf = cache / (self.voz.clave_frase(c.speech, c.dialog)[:20] + ".flac")
                wav = ac.level(sf.read(cf, dtype="float32")[0], sr) if cf.exists() else np.zeros(int(sr * 0.2), np.float32)
                start = pos
                pieces.append(wav)
                pos += len(wav)
                timeline[i] = (len(files), start / sr, pos / sr)
                gap = np.zeros(int(sr * c.pause), dtype=np.float32)
                pieces.append(gap)
                pos += len(gap)
            audio = np.concatenate(pieces).astype(np.float32)
            peak = float(np.max(np.abs(audio))) or 1.0
            if peak > 0.99:
                audio = audio / peak * 0.99
            name = f"audio/{gi + 1:03d}.mp3"
            ac.ffmpeg("-f", "f32le", "-ar", str(sr), "-ac", "1", "-i", "pipe:0",
                      "-af", "highpass=f=70,acompressor=threshold=-24dB:ratio=2:attack=15:release=250,alimiter=limit=0.93",
                      "-ar", str(sr), "-c:a", "libmp3lame", "-b:a", "80k", str(d / name), data=audio.tobytes())
            files.append({"name": name, "duration": round(len(audio) / sr, 3)})
        manifest = {
            "format": "audiolibro", "version": ac.VERSION, "title": libro["titulo"], "author": libro["autor"],
            "voice": self.voz.cfg.get("nombre_voz", "Tu voz"), "model": "simulada" if self.voz.simular else "chatterbox",
            "bookId": lid, "files": files, "sections": sections,
            "chunks": [{"text": chunks[i].text, "file": timeline[i][0], "start": round(timeline[i][1], 3),
                        "end": round(timeline[i][2], 3), "para": i} for i in range(len(chunks))],
        }
        tmp = d / "paquete.zip.tmp"
        with zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_STORED) as z:
            z.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False))
            for f in files:
                z.write(d / f["name"], f["name"])
        os.replace(tmp, d / "paquete.zip")
        shutil.rmtree(audio_dir, ignore_errors=True)


def ntfy(tema: str, body: bytes, headers: dict) -> None:
    if not tema:
        return
    try:
        req = urllib.request.Request("https://ntfy.sh/" + tema, data=body, method="POST", headers=headers)
        urllib.request.urlopen(req, timeout=15)
    except Exception as e:  # noqa: BLE001
        print("No pude avisar por ntfy:", e, flush=True)


def anunciar(cfg: dict, url: str) -> None:
    """Le dice a la app dónde está el servidor (la app lo busca en su código de ntfy)."""
    body = json.dumps({"audiolibro": "servidor", "tipo": "casa", "url": url, "clave": cfg["clave"],
                       "voz": cfg.get("nombre_voz", "Tu voz"), "v": VERSION}).encode()
    ntfy(cfg.get("codigo_app", ""), body, {"Title": "Servidor de Audiolibro", "Priority": "1", "Tags": "house"})


def avisar_listo(cfg: dict, titulo: str) -> None:
    aviso = cfg.get("aviso", "")
    if aviso:
        ntfy(aviso, f"«{titulo}» ya está grabado con tu voz. Abre Audiolibro para descargarlo.".encode(),
             {"Title": "Audiolibro listo", "Tags": "headphones"})


def make_handler(cfg: dict, voz: Voz, libros: Libros, datos: Path):
    clave = cfg["clave"]

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):
            pass

        def _cors(self):
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Clave, X-Nombre")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")

        def _send(self, code: int, body: bytes, ctype: str = "application/json"):
            self.send_response(code)
            self._cors()
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _json(self, code: int, data):
            self._send(code, json.dumps(data, ensure_ascii=False).encode())

        def _file(self, path: Path, ctype: str):
            size = path.stat().st_size
            start, end = 0, size - 1
            rng = self.headers.get("Range", "")
            m = re.match(r"bytes=(\d+)-(\d*)", rng)
            if m:
                start = int(m.group(1))
                end = int(m.group(2)) if m.group(2) else end
            self.send_response(206 if m else 200)
            self._cors()
            self.send_header("Content-Type", ctype)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(end - start + 1))
            if m:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.end_headers()
            with open(path, "rb") as f:
                f.seek(start)
                left = end - start + 1
                while left > 0:
                    buf = f.read(min(1 << 20, left))
                    if not buf:
                        break
                    self.wfile.write(buf)
                    left -= len(buf)

        def _ok(self) -> bool:
            if secrets.compare_digest(self.headers.get("X-Clave", ""), clave):
                return True
            self._json(401, {"error": "clave"})
            return False

        def _body(self, limit: int) -> bytes:
            n = int(self.headers.get("Content-Length", "0"))
            if n > limit:
                raise ValueError("demasiado grande")
            return self.rfile.read(n)

        def do_OPTIONS(self):
            self._send(204, b"", "text/plain")

        def do_GET(self):
            if not self._ok():
                return
            path = self.path.split("?")[0].rstrip("/")
            cel = datos / "voz" / "celular.tar.bz2"
            if path == "/estado":
                m = voz.muestra
                self._json(200, {
                    "listo": True, "tipo": "casa", "version": VERSION, "voz": cfg.get("nombre_voz", "Tu voz"),
                    "muestra": bool(m), "muestra_fecha": m.stat().st_mtime if m else None,
                    "velocidad": voz.velocidad, "grabando": libros.actual,
                    "celular": {"bytes": cel.stat().st_size, "fecha": cel.stat().st_mtime,
                                "hash": hashlib.sha1(f"{cel.stat().st_size}|{cel.stat().st_mtime}".encode()).hexdigest()[:12]}
                    if cel.exists() else None,
                    "error": voz.error,
                })
            elif path == "/libros":
                self._json(200, libros.lista())
            elif m := re.match(r"^/libros/([A-Za-z0-9_-]+)/paquete$", path):
                z = libros.dir / m.group(1) / "paquete.zip"
                if z.exists():
                    self._file(z, "application/zip")
                else:
                    self._json(404, {"error": "todavía no está listo"})
            elif path == "/voz-celular":
                if cel.exists():
                    self._file(cel, "application/x-bzip2")
                else:
                    self._json(404, {"error": "todavía no hay voz del celular"})
            else:
                self._json(404, {"error": "no existe"})

        def do_DELETE(self):
            if not self._ok():
                return
            m = re.match(r"^/libros/([A-Za-z0-9_-]+)$", self.path.split("?")[0].rstrip("/"))
            if m:
                libros.borrar(m.group(1))
                self._json(200, {"ok": True})
            else:
                self._json(404, {"error": "no existe"})

        def do_POST(self):
            if not self._ok():
                return
            path = self.path.split("?")[0].rstrip("/")
            try:
                if path == "/libros":
                    self._json(200, libros.agregar(json.loads(self._body(64 << 20) or b"{}")))
                elif path == "/voz":
                    data = self._body(40 << 20)
                    if len(data) < 2000:
                        raise ValueError("el audio está vacío")
                    ext = AUDIO_EXT.get(self.headers.get("Content-Type", "").split(";")[0].strip(), ".audio")
                    d = datos / "voz"
                    d.mkdir(exist_ok=True)
                    for old in d.glob("muestra.*"):
                        old.unlink()
                    (d / f"muestra{ext}").write_bytes(data)
                    nombre = self.headers.get("X-Nombre", "")
                    if nombre:
                        cfg["nombre_voz"] = urllib.request.unquote(nombre)[:60]
                        guardar_cfg(datos, cfg)
                    # Se prueba enseguida: si el audio no sirve, la app se entera ahora.
                    with voz.lock:
                        try:
                            voz.preparar()
                        except Exception as e:  # noqa: BLE001
                            for old in d.glob("muestra.*"):
                                old.unlink()
                            raise ValueError(f"no pude usar ese audio ({e})") from e
                    libros.cambio.set()
                    self._json(200, {"ok": True})
                elif path == "/voz-celular":
                    data = self._body(400 << 20)
                    if not data.startswith(b"BZh"):
                        raise ValueError("no es un .tar.bz2")
                    d = datos / "voz"
                    d.mkdir(exist_ok=True)
                    tmp = d / "celular.tar.bz2.tmp"
                    tmp.write_bytes(data)
                    os.replace(tmp, d / "celular.tar.bz2")
                    self._json(200, {"ok": True})
                elif path == "/frase":
                    texto = str(json.loads(self._body(64 << 10) or b"{}").get("texto", "")).strip()[:600]
                    speech = ac.to_speech(texto)
                    wav = voz.decir(speech, bool(ac.DIALOG_START.match(texto)))
                    wav = np.concatenate([np.zeros(int(voz.sr * 0.08), np.float32), ac.level(wav, voz.sr),
                                          np.zeros(int(voz.sr * 0.4), np.float32)])
                    self._send(200, wav_bytes(wav, voz.sr), "audio/wav")
                else:
                    self._json(404, {"error": "no existe"})
            except ValueError as e:
                self._json(400, {"error": str(e)})
            except Exception as e:  # noqa: BLE001
                traceback.print_exc()
                self._json(500, {"error": str(e)[:300]})

    return Handler


def guardar_cfg(datos: Path, cfg: dict) -> None:
    escribir_json(datos / "config.json", cfg)
    try:
        (datos / "config.json").chmod(0o600)
    except OSError:
        pass


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--datos", default=str(Path.home() / "audiolibro-datos"))
    ap.add_argument("--puerto", type=int, default=0, help="por defecto el de config.json (8765)")
    ap.add_argument("--codigo-app", default="", help="el código que muestra la app (se guarda en config.json)")
    ap.add_argument("--direccion", default="", help="cómo llega el celular al servidor; por defecto la IP de Tailscale")
    ap.add_argument("--simular", action="store_true", help="voz de prueba, sin modelo (para revisar)")
    ap.add_argument("--mostrar", action="store_true", help="muestra la dirección y la clave y sale")
    args = ap.parse_args(argv)

    datos = Path(args.datos).expanduser()
    (datos / "voz").mkdir(parents=True, exist_ok=True)
    cfg = leer_json(datos / "config.json", {})
    cfg.setdefault("clave", secrets.token_urlsafe(18))
    cfg.setdefault("puerto", 8765)
    cfg.setdefault("modelo", "v3")
    cfg.setdefault("nombre_voz", "Tu voz")
    if args.puerto:
        cfg["puerto"] = args.puerto
    if args.codigo_app:
        cfg["codigo_app"] = args.codigo_app.strip()
    if args.direccion:
        cfg["direccion"] = args.direccion.strip()
    guardar_cfg(datos, cfg)
    url = cfg.get("direccion") or direccion_tailscale(cfg["puerto"])
    if args.mostrar:
        print(f"{url}#{cfg['clave']}")
        return

    if cfg.get("hilos"):
        try:
            import torch
            torch.set_num_threads(int(cfg["hilos"]))
        except Exception:  # noqa: BLE001
            pass

    voz = Voz(datos, cfg, args.simular)
    libros = Libros(datos, voz)
    server = ThreadingHTTPServer(("0.0.0.0", cfg["puerto"]), make_handler(cfg, voz, libros, datos))
    print(f"Servidor de Audiolibro en {url}", flush=True)
    print(f"Código para la app (si no lo encuentra sola): {url}#{cfg['clave']}", flush=True)

    def avisos():
        while True:
            anunciar(cfg, cfg.get("direccion") or direccion_tailscale(cfg["puerto"]))
            time.sleep(6 * 3600)

    threading.Thread(target=avisos, daemon=True).start()

    def cargar():
        try:
            with voz.lock:
                voz.preparar()
        except Exception as e:  # noqa: BLE001
            voz.error = str(e)[:300]
            traceback.print_exc()

    threading.Thread(target=cargar, daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.shutdown()


if __name__ == "__main__":
    main()
