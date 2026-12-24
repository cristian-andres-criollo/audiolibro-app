#!/usr/bin/env python3
"""Entrena la «voz del celular»: una voz Piper liviana que suena como tu voz clonada.

1. Chatterbox (GPU) lee ~1.500 frases variadas con tu voz → un conjunto de entrenamiento de ~1,5 h.
2. Se ajusta la voz mexicana «ald» de Piper (medium) con esas frases.
3. Se exporta a ONNX con los datos que necesita sherpa-onnx y se empaqueta como .tar.bz2,
   listo para que el servidor casero se lo entregue a la app.

Todo se guarda en la carpeta de trabajo (en Colab, en Drive): si Colab se desconecta, se vuelve a
correr el mismo comando y sigue donde iba (frases ya grabadas y el último punto del entrenamiento).

    python3 entrenar_voz_celular.py --voz mi_voz.ogg --trabajo /content/drive/MyDrive/Audiolibros/voz_celular \
        [--libros carpeta_con_pdf_epub_txt] [--frases 1500] [--epocas 600] [--procesos 2]
    python3 entrenar_voz_celular.py ... --solo-datos        (solo el paso 1)
    python3 entrenar_voz_celular.py ... --solo-exportar     (solo el paso 3, con el último punto)
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import re
import shutil
import subprocess
import sys
import tarfile
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import audiolibro_colab as ac  # noqa: E402

PIPER_REPO = "https://github.com/OHF-voice/piper1-gpl.git"
CKPT_REPO = "rhasspy/piper-checkpoints"
CKPT_DIR = "es/es_MX/ald/medium/"
BASE_TAR = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-es_MX-ald-medium.tar.bz2"
# Libros en español de dominio público (Proyecto Gutenberg), por si no hay libros propios.
GUTENBERG = [
    "https://www.gutenberg.org/cache/epub/15532/pg15532.txt",   # Marianela, Galdós
    "https://www.gutenberg.org/cache/epub/24536/pg24536.txt",   # Doña Perfecta, Galdós
    "https://www.gutenberg.org/cache/epub/17073/pg17073.txt",   # La Regenta (fragmento)
    "https://www.gutenberg.org/cache/epub/29506/pg29506.txt",   # María, Jorge Isaacs
    "https://www.gutenberg.org/cache/epub/14765/pg14765.txt",   # Cuentos, Rubén Darío
]
SR_PIPER = 22050


def sh(*cmd: str, cwd: str | None = None) -> None:
    print("$", " ".join(cmd), flush=True)
    subprocess.run(cmd, check=True, cwd=cwd)


# ─────────── 1. frases ───────────

def textos(libros: str, work: Path) -> list[str]:
    paras: list[str] = []
    if libros and Path(libros).is_dir():
        for f in sorted(Path(libros).iterdir()):
            if f.suffix.lower() in (".pdf", ".epub", ".txt"):
                try:
                    paras += [p.text for p in ac.extract(f).paras if not p.heading]
                    print(f"  texto de {f.name}")
                except Exception as e:  # noqa: BLE001
                    print(f"  no pude leer {f.name}: {e}")
    if len(paras) < 2000:
        cache = work / "gutenberg"
        cache.mkdir(parents=True, exist_ok=True)
        for url in GUTENBERG:
            dest = cache / Path(url).name
            if not dest.exists():
                try:
                    with urllib.request.urlopen(url, timeout=60) as r:
                        dest.write_bytes(r.read())
                except Exception as e:  # noqa: BLE001
                    print(f"  no pude bajar {url}: {e}")
                    continue
            t = dest.read_text("utf-8", errors="ignore")
            # Sin la licencia del principio y del final.
            a = t.find("*** START")
            b = t.find("*** END")
            t = t[t.find("\n", a) + 1 if a >= 0 else 0: b if b > 0 else len(t)]
            paras += [re.sub(r"\s+", " ", p).strip() for p in re.split(r"\n\s*\n", t)]
    return [p for p in paras if len(p) > 30]


def elegir_frases(paras: list[str], n: int) -> list[str]:
    """Frases de 25 a 190 caracteres (2–12 s), sin repetir, con preguntas y diálogos de vez en cuando."""
    out, vistos = [], set()
    rnd = random.Random(8)
    for p in paras:
        for s in ac.SENT_END.split(p):
            s = s.strip().strip("—–-").strip()
            if not 25 <= len(s) <= 190 or not re.search(r"[.!?…]$", s):
                continue
            if re.search(r"[0-9]{5,}|https?:|[A-Z]{5,}|[\[\]{}<>@#_*=]", s):
                continue
            k = re.sub(r"\W+", "", s.lower())
            if k in vistos:
                continue
            vistos.add(k)
            out.append(s)
    rnd.shuffle(out)
    # Más preguntas y exclamaciones de las que salen al azar: así la voz aprende a entonarlas.
    preg = [s for s in out if s.endswith(("?", "!"))]
    resto = [s for s in out if not s.endswith(("?", "!"))]
    k = min(len(preg), n // 6)
    return (preg[:k] + resto[: n - k])[:n]


def grabar(args, work: Path, frases: list[str], parte: str = "") -> None:
    import numpy as np
    import soundfile as sf

    wavs = work / "datos" / "wav"
    wavs.mkdir(parents=True, exist_ok=True)
    voz = work / "voz.wav"
    k, n = (int(x) for x in parte.split("/")) if parte else (0, 1)
    pendientes = [(i, f) for i, f in enumerate(frases) if not (wavs / f"f{i:05d}.wav").exists()][k::n]
    if not pendientes:
        return
    tts = ac.FakeTTS() if args.simular else ac.ChatterboxVoice(args.modelo, voz, args.exageracion, 0.5, 0.8)
    t0 = time.time()
    for j, (i, f) in enumerate(pendientes):
        speech = ac.to_speech(f)
        wav = ac.synth_chunk(tts, speech, 1000 + i)
        wav = ac.level(ac.trim(wav, tts.sr), tts.sr)
        audio = ac.ffmpeg("-f", "f32le", "-ar", str(tts.sr), "-ac", "1", "-i", "pipe:0", "-ar", str(SR_PIPER),
                          "-f", "f32le", "pipe:1", data=wav.astype(np.float32).tobytes())
        out = np.frombuffer(audio, dtype=np.float32)
        tmp = wavs / f"f{i:05d}.tmp.wav"
        sf.write(tmp, out, SR_PIPER, subtype="PCM_16")
        os.replace(tmp, wavs / f"f{i:05d}.wav")
        if j % 20 == 0:
            el = time.time() - t0
            print(f"  [{k + 1}/{n}] {j + 1}/{len(pendientes)} frases · faltan ~{el / (j + 1) * (len(pendientes) - j - 1) / 60:.0f} min",
                  flush=True)


def datos(args, work: Path) -> Path:
    work.mkdir(parents=True, exist_ok=True)
    ac.prepare_voice(Path(args.voz), work / "voz.wav")
    lista = work / "datos" / "frases.json"
    lista.parent.mkdir(parents=True, exist_ok=True)
    if lista.exists():
        frases = json.loads(lista.read_text("utf-8"))
    else:
        print("== Eligiendo frases")
        frases = elegir_frases(textos(args.libros, work), args.frases)
        lista.write_text(json.dumps(frases, ensure_ascii=False), "utf-8")
    print(f"== Grabando {len(frases)} frases con tu voz (Chatterbox)")
    if args.procesos > 1:
        procs = [subprocess.Popen([sys.executable, __file__, *sys.argv[1:], "--parte", f"{k}/{args.procesos}"])
                 for k in range(args.procesos)]
        for p in procs:
            p.wait()
    grabar(args, work, frases)
    # metadata.csv: archivo|texto tal como se leyó (con los números en palabras).
    wavs = work / "datos" / "wav"
    filas = [f"f{i:05d}.wav|{ac.to_speech(f)}" for i, f in enumerate(frases) if (wavs / f"f{i:05d}.wav").exists()]
    csv = work / "datos" / "metadata.csv"
    csv.write_text("\n".join(filas) + "\n", "utf-8")
    import soundfile as sf
    horas = sum(sf.info(str(wavs / r.split("|")[0])).duration for r in filas) / 3600
    print(f"Datos listos: {len(filas)} frases, {horas:.2f} h de audio.")
    return csv


# ─────────── 2. entrenamiento ───────────

def instalar_piper(work: Path) -> Path:
    repo = Path("/content/piper1-gpl" if Path("/content").exists() else work / "piper1-gpl")
    if not (repo / ".ok").exists():
        if not repo.exists():
            sh("git", "clone", "-q", "--depth", "1", PIPER_REPO, str(repo))
        sh(sys.executable, "-m", "pip", "install", "-q", "-e", ".[train]", cwd=str(repo))
        sh("bash", "build_monotonic_align.sh", cwd=str(repo))
        sh(sys.executable, "setup.py", "build_ext", "--inplace", cwd=str(repo))
        (repo / ".ok").write_text("ok")
    return repo


def checkpoint_base(work: Path) -> Path:
    from huggingface_hub import hf_hub_download, list_repo_files

    files = [f for f in list_repo_files(CKPT_REPO, repo_type="dataset") if f.startswith(CKPT_DIR) and f.endswith(".ckpt")]
    if not files:
        raise SystemExit(f"No encontré el punto de partida en {CKPT_REPO}/{CKPT_DIR}")
    return Path(hf_hub_download(CKPT_REPO, sorted(files)[-1], repo_type="dataset"))


def ultimo_punto(work: Path) -> Path | None:
    pts = sorted((work / "entrenamiento").glob("lightning_logs/version_*/checkpoints/last.ckpt"),
                 key=lambda p: p.stat().st_mtime)
    return pts[-1] if pts else None


def entrenar(args, work: Path, csv: Path) -> None:
    repo = instalar_piper(work)
    root = work / "entrenamiento"
    root.mkdir(exist_ok=True)
    cmd = [sys.executable, "-m", "piper.train", "fit"]
    if not (repo / "src" / "piper" / "train").exists():
        cmd = [sys.executable, "-m", "piper_tts.train", "fit"]
    cmd += [
        "--data.voice_name", "propia",
        "--data.csv_path", str(csv),
        "--data.audio_dir", str(csv.parent / "wav"),
        "--model.sample_rate", str(SR_PIPER),
        "--data.espeak_voice", "es-419",
        "--data.cache_dir", str(Path("/content/piper_cache") if Path("/content").exists() else root / "cache"),
        "--data.config_path", str(root / "config.json"),
        "--data.batch_size", str(args.lote),
        "--trainer.max_epochs", str(args.epocas),
        "--trainer.default_root_dir", str(root),
        "--trainer.check_val_every_n_epoch", "25",
        "--model.mos_metric", "none",
    ]
    last = ultimo_punto(work)
    if last:
        print(f"== Sigo el entrenamiento desde {last}")
        cmd += ["--ckpt_path", str(last)]
    else:
        print("== Entrenando desde la voz mexicana «ald» de Piper")
        cmd += ["--model.warmstart_ckpt", str(checkpoint_base(work))]
    sh(*cmd, cwd=str(repo))


# ─────────── 3. exportar ───────────

def exportar(args, work: Path) -> Path:
    import onnx

    repo = instalar_piper(work)
    last = ultimo_punto(work)
    if not last:
        raise SystemExit("Todavía no hay entrenamiento para exportar.")
    salida = work / "exportado"
    salida.mkdir(exist_ok=True)
    onnx_path = salida / "propia.onnx"
    mod = "piper.train.export_onnx" if (repo / "src" / "piper" / "train").exists() else "piper_tts.train.export_onnx"
    sh(sys.executable, "-m", mod, "--checkpoint", str(last), "--output-file", str(onnx_path), cwd=str(repo))

    # Los datos que sherpa-onnx lee del .onnx y tokens.txt se copian de la voz «ald» original (mismos fonemas).
    base = salida / "base"
    if not (base / "tokens.txt").exists():
        base.mkdir(exist_ok=True)
        tb = salida / "base.tar.bz2"
        with urllib.request.urlopen(BASE_TAR, timeout=300) as r, open(tb, "wb") as f:
            shutil.copyfileobj(r, f)
        with tarfile.open(tb) as t:
            for m in t.getmembers():
                name = Path(m.name).name
                if name in ("tokens.txt", "es_MX-ald-medium.onnx") and m.isfile():
                    (base / name).write_bytes(t.extractfile(m).read())
        tb.unlink()
    meta = {p.key: p.value for p in onnx.load(str(base / "es_MX-ald-medium.onnx"), load_external_data=False).metadata_props}
    m = onnx.load(str(onnx_path))
    del m.metadata_props[:]
    meta.update({"voice": "propia", "comment": "piper (audiolibro: voz propia)"})
    for k, v in meta.items():
        p = m.metadata_props.add()
        p.key, p.value = k, v
    onnx.save(m, str(onnx_path))

    paquete = work / "voz_celular.tar.bz2"
    with tarfile.open(paquete, "w:bz2") as t:
        t.add(onnx_path, "vits-piper-propia/propia.onnx")
        t.add(base / "tokens.txt", "vits-piper-propia/tokens.txt")
        if (work / "entrenamiento" / "config.json").exists():
            t.add(work / "entrenamiento" / "config.json", "vits-piper-propia/propia.onnx.json")
    print(f"✅ Voz del celular lista: {paquete} ({paquete.stat().st_size / 1e6:.0f} MB)")
    probar(onnx_path, base / "tokens.txt", salida / "prueba.wav")
    return paquete


def probar(onnx_path: Path, tokens: Path, out: Path) -> None:
    """Revisa que sherpa-onnx (lo mismo que usa el celular) abra el modelo."""
    try:
        import sherpa_onnx
    except ImportError:
        subprocess.run([sys.executable, "-m", "pip", "install", "-q", "sherpa-onnx"], check=False)
        try:
            import sherpa_onnx
        except ImportError:
            print("(sin revisión con sherpa-onnx)")
            return
    try:
        cfg = sherpa_onnx.OfflineTtsConfig(model=sherpa_onnx.OfflineTtsModelConfig(
            vits=sherpa_onnx.OfflineTtsVitsModelConfig(model=str(onnx_path), tokens=str(tokens))))
        tts = sherpa_onnx.OfflineTts(cfg)
        print(f"sherpa-onnx abre la voz ({tts.sample_rate} Hz). ✅")
    except Exception as e:  # noqa: BLE001
        print("❌ sherpa-onnx no abrió el modelo:", e)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--voz", required=True)
    ap.add_argument("--trabajo", required=True)
    ap.add_argument("--libros", default="")
    ap.add_argument("--frases", type=int, default=1500)
    ap.add_argument("--epocas", type=int, default=600, help="más = más parecida y más tiempo (600 ≈ 6–8 h en L4)")
    ap.add_argument("--lote", type=int, default=32)
    ap.add_argument("--procesos", type=int, default=2)
    ap.add_argument("--modelo", choices=["latam", "v3"], default="v3")
    ap.add_argument("--exageracion", type=float, default=0.45)
    ap.add_argument("--simular", action="store_true")
    ap.add_argument("--solo-datos", action="store_true")
    ap.add_argument("--solo-exportar", action="store_true")
    ap.add_argument("--parte", default="", help=argparse.SUPPRESS)
    args = ap.parse_args(argv)
    work = Path(args.trabajo)
    if args.parte:
        frases = json.loads((work / "datos" / "frases.json").read_text("utf-8"))
        grabar(args, work, frases, args.parte)
        return
    if args.solo_exportar:
        exportar(args, work)
        return
    csv = datos(args, work)
    if args.solo_datos:
        return
    entrenar(args, work, csv)
    exportar(args, work)


if __name__ == "__main__":
    main()
