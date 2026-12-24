#!/usr/bin/env python3
"""Genera un audiolibro con una voz clonada (Chatterbox, español latino) para la app Audiolibro.

Se ejecuta en Google Colab o Kaggle con GPU. Toma un libro (PDF, EPUB o TXT) y una muestra de voz
(10-20 s, sirve una nota de voz de WhatsApp) y produce `Titulo.audiolibro.zip`: los capítulos en MP3
y un manifest.json con el texto y el tiempo de cada frase, para que la app resalte lo que va leyendo.

Lo ya generado se guarda en una caché, así que si Colab se desconecta basta con volver a ejecutar.
"""
from __future__ import annotations

import argparse
import hashlib
import html
import json
import math
import os
import re
import shutil
import subprocess
import sys
import time
import unicodedata
import zipfile
from dataclasses import dataclass, field
from html.parser import HTMLParser
from pathlib import Path
from xml.etree import ElementTree as ET

import numpy as np

SR = 24000
VERSION = 1
LATAM_REPO = "ResembleAI/Chatterbox-Multilingual-es-mx-latam"
BASE_REPO = "ResembleAI/chatterbox"
BASE_FILES = ["ve.pt", "s3gen.pt", "grapheme_mtl_merged_expanded_v1.json", "conds.pt", "Cangjie5_TC.json"]


# ───────────────────────────── texto ─────────────────────────────

@dataclass
class Para:
    text: str
    heading: bool = False
    level: int = 1


@dataclass
class Book:
    title: str
    author: str = ""
    paras: list[Para] = field(default_factory=list)
    # (título, nivel, índice de párrafo)
    toc: list[tuple[str, int, int]] = field(default_factory=list)


def tidy(s: str) -> str:
    s = unicodedata.normalize("NFC", s)
    s = s.replace("­", "").replace("ﬁ", "fi").replace("ﬂ", "fl")
    s = re.sub(r"[​-‏﻿]", "", s)
    return re.sub(r"\s+", " ", s).strip()


HEADING_WORDS = re.compile(
    r"^(cap[ií]tulo|parte|libro|pr[oó]logo|ep[ií]logo|introducci[oó]n|pre[aá]mbulo|prefacio|"
    r"conclusi[oó]n|ap[eé]ndice|anexo|agradecimientos|nota del autor)\b", re.I)


def looks_heading(text: str) -> bool:
    return len(text) <= 90 and (bool(HEADING_WORDS.match(text)) or bool(re.fullmatch(r"[IVXLC]+\.?|\d{1,3}\.?", text)))


def extract_txt(path: Path) -> Book:
    raw = path.read_bytes()
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = raw.decode("cp1252", errors="replace")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    blocks = re.split(r"\n\s*\n", text) if re.search(r"\n\s*\n", text) else text.split("\n")
    book = Book(title=path.stem.replace("_", " "))
    for b in blocks:
        t = tidy(re.sub(r"-\n(?=[a-záéíóúñ])", "", b))
        if not t:
            continue
        h = looks_heading(t)
        if h:
            book.toc.append((t, 1, len(book.paras)))
        book.paras.append(Para(t, h))
    return book


def extract_pdf(path: Path) -> Book:
    import pymupdf

    doc = pymupdf.open(path)
    pages: list[list[tuple[str, float]]] = []
    sizes: list[float] = []
    for page in doc:
        blocks = []
        for b in page.get_text("dict", sort=True)["blocks"]:
            if b.get("type") != 0:
                continue
            lines, size = [], 0.0
            for line in b["lines"]:
                spans = [s for s in line["spans"] if s["text"].strip()]
                if not spans:
                    continue
                lines.append("".join(s["text"] for s in line["spans"]))
                size = max(size, max(s["size"] for s in spans))
                sizes.extend(s["size"] for s in spans)
            if not lines:
                continue
            text = ""
            for ln in lines:
                ln = ln.strip()
                if text.endswith("-") and ln[:1].islower():
                    text = text[:-1] + ln
                else:
                    text = f"{text} {ln}" if text else ln
            blocks.append((tidy(text), size))
        pages.append(blocks)

    # Encabezados y pies: repetidos en muchas páginas o números de página.
    norm = lambda t: re.sub(r"\d+", "#", t.lower()).strip()
    pagenum = re.compile(r"^[\s\-–—·|]*((p[áa]g(ina)?\.?|page)\s*)?\d{1,4}(\s*(de|of|/)\s*\d{1,4})?[\s\-–—·|]*$", re.I)
    counts: dict[str, int] = {}
    for blocks in pages:
        for t, _ in {*blocks[:2], *blocks[-2:]}:
            counts[norm(t)] = counts.get(norm(t), 0) + 1
    limit = max(3, math.ceil(len(pages) * 0.3))

    body = sorted(sizes)[len(sizes) // 2] if sizes else 10
    meta_title = tidy(doc.metadata.get("title") or "")
    if re.match(r"^(untitled|sin t[ií]tulo|microsoft|documento\d*|document\d*)\b|\.(docx?|pdf|indd)$", meta_title, re.I):
        meta_title = ""
    book = Book(title=meta_title or path.stem.replace("_", " "),
                author=tidy(doc.metadata.get("author") or ""))
    page_first_para: list[int] = []
    for blocks in pages:
        page_first_para.append(len(book.paras))
        for i, (t, size) in enumerate(blocks):
            edge = i < 2 or i >= len(blocks) - 2
            if edge and (pagenum.match(t) or counts.get(norm(t), 0) >= limit):
                continue
            heading = len(t) <= 120 and (size >= body * 1.2 or looks_heading(t)) and not t.endswith(",")
            prev = book.paras[-1] if book.paras else None
            # Un párrafo que sigue en la página siguiente.
            if prev and not prev.heading and not heading and not re.search(r"[.!?…:»”\"')]$", prev.text) and t[:1].islower():
                prev.text = (prev.text[:-1] + t) if prev.text.endswith("-") else f"{prev.text} {t}"
                continue
            book.paras.append(Para(t, heading))

    toc = doc.get_toc(simple=True)
    if toc:
        for level, title, page in toc:
            if 1 <= page <= len(page_first_para):
                idx = page_first_para[page - 1]
                # Busca el título en los primeros párrafos de esa página.
                for j in range(idx, min(idx + 8, len(book.paras))):
                    if tidy(title).lower()[:30] in book.paras[j].text.lower():
                        idx = j
                        book.paras[j].heading = True
                        break
                book.toc.append((tidy(title), level, min(idx, max(0, len(book.paras) - 1))))
    else:
        book.toc = [(p.text, 1, i) for i, p in enumerate(book.paras) if p.heading]
    return book


class _EpubParser(HTMLParser):
    BLOCK = {"p", "div", "li", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "dd", "dt", "td", "pre", "br", "section"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out: list[Para] = []
        self.buf: list[str] = []
        self.tag_stack: list[str] = []
        self.skip = 0

    def flush(self):
        t = tidy("".join(self.buf))
        self.buf = []
        if t:
            h = next((int(x[1]) for x in reversed(self.tag_stack) if re.fullmatch(r"h[1-6]", x)), 0)
            self.out.append(Para(t, bool(h), max(1, h - 1) if h else 1))

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style", "head"):
            self.skip += 1
        if tag in self.BLOCK:
            self.flush()
        self.tag_stack.append(tag)

    def handle_endtag(self, tag):
        if tag in ("script", "style", "head"):
            self.skip = max(0, self.skip - 1)
        if tag in self.BLOCK:
            self.flush()
        if tag in self.tag_stack:
            while self.tag_stack and self.tag_stack.pop() != tag:
                pass

    def handle_data(self, data):
        if not self.skip:
            self.buf.append(data)


def extract_epub(path: Path) -> Book:
    z = zipfile.ZipFile(path)
    ns = {"c": "urn:oasis:names:tc:opendocument:xmlns:container", "o": "http://www.idpf.org/2007/opf",
          "dc": "http://purl.org/dc/elements/1.1/"}
    opf_path = ET.fromstring(z.read("META-INF/container.xml")).find(".//c:rootfile", ns).get("full-path")
    base = opf_path.rsplit("/", 1)[0] + "/" if "/" in opf_path else ""
    opf = ET.fromstring(z.read(opf_path))
    title = opf.findtext(".//dc:title", "", ns) or path.stem
    author = opf.findtext(".//dc:creator", "", ns) or ""
    manifest = {i.get("id"): i.get("href") for i in opf.iter("{http://www.idpf.org/2007/opf}item")}
    book = Book(title=tidy(title), author=tidy(author))
    names = set(z.namelist())
    for ref in opf.iter("{http://www.idpf.org/2007/opf}itemref"):
        href = manifest.get(ref.get("idref"))
        if not href:
            continue
        full = os.path.normpath(base + href.split("#")[0]).replace("\\", "/")
        if full not in names:
            continue
        p = _EpubParser()
        p.feed(z.read(full).decode("utf-8", errors="replace"))
        p.flush()
        for para in p.out:
            if para.heading:
                book.toc.append((para.text, para.level, len(book.paras)))
            book.paras.append(para)
    return book


def extract(path: Path) -> Book:
    ext = path.suffix.lower()
    if ext == ".pdf":
        book = extract_pdf(path)
    elif ext == ".epub":
        book = extract_epub(path)
    else:
        book = extract_txt(path)
    drop_index_pages(book)
    if not book.paras:
        sys.exit("No encontré texto en el libro. Si es un PDF escaneado, todavía no se puede leer.")
    return book


# «Capítulo I: Después De La Audiencia ............ 7»: línea de índice con puntos guía y número de página.
INDEX_LINE = re.compile(r"(?:\.\s?|…\s?|·\s?|_\s?){4,}\s*\d{1,4}\s*$")
INDEX_TITLE = re.compile(r"^(tabla de contenidos?|[íi]ndice( general)?|contenidos?|sumario)\.?$", re.I)


def drop_index_pages(book: Book) -> None:
    """Quita la tabla de contenido del libro: no se lee en voz alta ni cuenta como capítulo."""
    paras = book.paras
    drop: set[int] = set()
    for i, p in enumerate(paras):
        if len(p.text) <= 160 and INDEX_LINE.search(p.text):
            drop.add(i)
        elif INDEX_TITLE.match(p.text):
            # El título del índice, y lo que le sigue si son líneas que terminan en número de página.
            j = i + 1
            while j < len(paras) and len(paras[j].text) <= 160 and re.search(r"\s\d{1,4}$", paras[j].text):
                drop.add(j)
                j += 1
            if j > i + 1 or (j < len(paras) and INDEX_LINE.search(paras[j].text)):
                drop.add(i)
    if not drop or len(drop) == len(paras):
        return
    new_index, kept = {}, []
    for i, p in enumerate(paras):
        new_index[i] = len(kept)  # un título borrado apunta al párrafo siguiente que sí queda
        if i not in drop:
            kept.append(p)
    book.paras = kept
    book.toc = [(t, lvl, min(new_index[i], len(kept) - 1)) for t, lvl, i in book.toc
                if i not in drop and not INDEX_LINE.search(t) and not INDEX_TITLE.match(t)]


# ───────────────────────── normalización ─────────────────────────

ABBREVIATIONS = [
    (r"\bDra\.", "doctora"), (r"\bDr\.", "doctor"), (r"\bSrta\.", "señorita"), (r"\bSra\.", "señora"),
    (r"\bSres\.", "señores"), (r"\bSr\.", "señor"), (r"\bUds\.", "ustedes"), (r"\bUd\.", "usted"),
    (r"\bVd\.", "usted"), (r"\bLic\.", "licenciado"), (r"\bIng\.", "ingeniero"), (r"\bProf\.", "profesor"),
    (r"\bArq\.", "arquitecto"), (r"\bAv(?:da)?\.", "avenida"), (r"\bCra\.", "carrera"), (r"\bCl\.", "calle"),
    (r"\bpágs?\.", "página"), (r"\bpp\.", "páginas"), (r"\bcap\.", "capítulo"),
    (r"\b(?:núm|nro|No)\.(?=\s*\d)", "número"), (r"\bn\.º", "número"), (r"\baprox\.", "aproximadamente"),
    (r"\betc\.(?=\s*$)", "etcétera."), (r"\betc\.", "etcétera"), (r"\bEE\.\s?UU\.", "Estados Unidos"),
    (r"\bvs\.", "contra"), (r"\bp\.\s?ej\.", "por ejemplo"), (r"\bvol\.", "volumen"), (r"\bed\.", "edición"),
    (r"\bkm\b", "kilómetros"), (r"\bkg\b", "kilos"), (r"\bcm\b", "centímetros"), (r"&", " y "),
    (r"%", " por ciento"), (r"\bUS\$\s?", "dólares "), (r"€", " euros"),
]
ABBREVIATIONS = [(re.compile(a), b) for a, b in ABBREVIATIONS]
ROMAN_VALUES = {"I": 1, "V": 5, "X": 10, "L": 50, "C": 100, "D": 500, "M": 1000}
ROMAN_OK = re.compile(r"^M{0,3}(CM|CD|D?C{0,3})(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})$")
ROMAN_CONTEXT = re.compile(r"^(siglos?|cap[ií]tulos?|tomos?|partes?|libros?|vol[uú]men(es)?|actos?|escenas?|"
                           r"lecci[oó]n|tema|unidad|art[ií]culo|fase|nivel)$", re.I)
ORDINALS = ["", "primero", "segundo", "tercero", "cuarto", "quinto", "sexto", "séptimo", "octavo", "noveno", "décimo"]


def roman_to_int(r: str) -> int:
    n = 0
    for i, ch in enumerate(r):
        v, nxt = ROMAN_VALUES[ch], ROMAN_VALUES.get(r[i + 1], 0) if i + 1 < len(r) else 0
        n += -v if v < nxt else v
    return n


def _roman(m: re.Match) -> str:
    prev, roman = m.group(1), m.group(2)
    if not ROMAN_OK.match(roman):
        return m.group(0)
    n = roman_to_int(roman)
    word = re.sub(r"[^\w]", "", prev)
    if ROMAN_CONTEXT.match(word):
        return f"{prev} {n}"
    if re.fullmatch(r"[A-ZÁÉÍÓÚÑ][a-záéíóúñ]+", prev):
        return f"{prev} {ORDINALS[n] if n <= 10 else n}"
    return m.group(0)


def _number(m: re.Match) -> str:
    from num2words import num2words

    s = m.group(0)
    ordinal = re.search(r"[.]?[º°ª]$", s)
    s = re.sub(r"[.]?[º°ª]$", "", s)
    if ordinal:
        try:
            return num2words(int(s.replace(".", "")), lang="es", to="ordinal")
        except Exception:
            return s
    if re.fullmatch(r"\d{1,3}(\.\d{3})+", s):  # 25.000
        return num2words(int(s.replace(".", "")), lang="es")
    if re.fullmatch(r"\d+,\d+", s):  # 6,5
        a, b = s.split(",")
        dec = num2words(int(b), lang="es") if not b.startswith("0") else " ".join(num2words(int(c), lang="es") for c in b)
        return f"{num2words(int(a), lang='es')} coma {dec}"
    if re.fullmatch(r"\d+", s) and len(s) <= 12:
        return num2words(int(s), lang="es")
    return s


def _clock(m: re.Match) -> str:
    from num2words import num2words

    h, mi = int(m.group(1)), int(m.group(2))
    if h > 24 or mi > 59:
        return m.group(0)
    hs = "una" if h in (1, 13) else num2words(h, lang="es")
    return f"{hs} en punto" if mi == 0 else f"{hs} y {num2words(mi, lang='es')}"


LEXICON: list[tuple[re.Pattern, str]] = []


def load_lexicon(spec: str) -> None:
    """Diccionario de pronunciación: «Celes = Seles; Rio = Río» o un archivo con una regla por línea."""
    LEXICON.clear()
    if not spec.strip():
        return
    path = Path(spec)
    text = path.read_text(encoding="utf-8") if len(spec) < 300 and path.is_file() else spec
    for rule in re.split(r"[;\n]", text):
        if "=" not in rule or rule.strip().startswith("#"):
            continue
        word, say = (x.strip() for x in rule.split("=", 1))
        if word and say:
            LEXICON.append((re.compile(rf"(?<!\w){re.escape(word)}(?!\w)", re.IGNORECASE), say))
    if LEXICON:
        print(f"Diccionario: {len(LEXICON)} palabra(s) con pronunciación propia.")


def apply_lexicon(text: str) -> str:
    for pat, say in LEXICON:
        text = pat.sub(say, text)
    return text


def to_speech(text: str) -> str:
    t = apply_lexicon(text)
    for rx, rep in ABBREVIATIONS:
        t = rx.sub(rep, t)
    t = re.sub(r"(\S+)\s+([IVXLCDM]{1,7})\b(?![.'’]?\w)", _roman, t)
    t = re.sub(r"\$\s?(\d[\d.,]*\d|\d)", r"\1 pesos", t)
    t = re.sub(r"\b(\d{1,2}):(\d{2})\b", _clock, t)
    t = re.sub(r"\d+(?:[.,]\d+)*(?:\.?[º°ª])?", _number, t)
    t = re.sub(r"https?://\S+|www\.\S+", "un enlace", t)
    t = re.sub(r"[*_#|<>\[\]{}~^=]", " ", t)
    t = t.replace("—", ", ").replace("–", ", ").replace("…", "...")
    return re.sub(r"\s+([,.;:])", r"\1", re.sub(r"\s+", " ", t)).strip()


# ─────────────────────────── trozos ───────────────────────────

SENT_END = re.compile(r"(?<=[.!?…])[»”\"')\]]*\s+(?=[¿¡«“\"(\[A-ZÁÉÍÓÚÑ0-9—–-])")


@dataclass
class Chunk:
    text: str        # lo que se ve en la app
    speech: str      # lo que se lee
    pause: float     # silencio después (s)
    para: int
    dialog: bool = False  # el párrafo es un diálogo (empieza con raya o comillas)


def split_long(s: str, limit: int) -> list[str]:
    if len(s) <= limit:
        return [s]
    parts, cur = [], ""
    for piece in re.split(r"(?<=[,;:])\s+", s):
        if cur and len(cur) + len(piece) + 1 > limit:
            parts.append(cur)
            cur = piece
        else:
            cur = f"{cur} {piece}" if cur else piece
    if cur:
        parts.append(cur)
    out = []
    for p in parts:  # sin comas: corta por palabras
        while len(p) > limit:
            cut = p.rfind(" ", 0, limit)
            cut = cut if cut > limit // 2 else limit
            out.append(p[:cut].strip())
            p = p[cut:].strip()
        if p:
            out.append(p)
    return out


DIALOG_START = re.compile(r"^\s*[—–―«“\"]|^\s*-(?=\s*[¿¡A-ZÁÉÍÓÚÑ])")


def make_chunks(book: Book, target: int = 260, hard: int = 380) -> list[Chunk]:
    chunks: list[Chunk] = []
    para_first: list[int] = []
    for pi, para in enumerate(book.paras):
        para_first.append(len(chunks))
        if para.heading:
            if chunks:
                chunks[-1].pause = max(chunks[-1].pause, 1.0)
            chunks.append(Chunk(para.text, to_speech(para.text.rstrip(".")) + ".", 0.8, pi))
            continue
        is_dialog = bool(DIALOG_START.match(para.text))
        sentences = [s for s in SENT_END.split(para.text) if s.strip()]
        pieces: list[tuple[str, bool]] = []  # (texto, termina frase)
        for s in sentences:
            sub = split_long(s.strip(), hard)
            pieces += [(x, i == len(sub) - 1) for i, x in enumerate(sub)]
        cur, cur_end = "", True
        for text, ends in pieces:
            if cur and len(cur) + len(text) + 1 > target:
                chunks.append(Chunk(cur, to_speech(cur), 0.3 if cur_end else 0.12, pi, is_dialog))
                cur = text
            else:
                cur = f"{cur} {text}" if cur else text
            cur_end = ends
        if cur:
            chunks.append(Chunk(cur, to_speech(cur), 0.6, pi, is_dialog))
    book._para_first = para_first  # type: ignore[attr-defined]
    return [c for c in chunks if re.search(r"\w", c.speech)]


# ─────────────────────────── voz ───────────────────────────

def ffmpeg(*args: str, data: bytes | None = None) -> bytes:
    r = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args], input=data,
                       capture_output=True)
    if r.returncode:
        sys.exit("ffmpeg falló: " + r.stderr.decode(errors="replace")[-500:])
    return r.stdout


def prepare_voice(src: Path, dest: Path, seconds: float = 14.0) -> Path:
    """Convierte la muestra a WAV 24 kHz mono, quita silencios y deja unos 14 s de habla."""
    import soundfile as sf

    raw = ffmpeg("-i", str(src), "-ac", "1", "-ar", str(SR), "-f", "f32le", "pipe:1")
    wav = np.frombuffer(raw, dtype=np.float32).copy()
    if len(wav) < SR * 3:
        sys.exit("La muestra de voz es muy corta: necesito al menos 5 segundos hablando.")
    try:
        import librosa

        wav = wav[:SR * 120]
        parts = librosa.effects.split(wav, top_db=35, frame_length=1024, hop_length=256)
        gap = np.zeros(int(SR * 0.15), dtype=np.float32)
        voiced = []
        for a, b in parts:
            voiced += [wav[a:b], gap]
        if voiced:
            wav = np.concatenate(voiced)
    except ImportError:
        pass
    wav = wav[: int(SR * seconds)]
    peak = float(np.max(np.abs(wav))) or 1.0
    wav = wav / peak * 0.9
    sf.write(dest, wav, SR)
    print(f"Muestra de voz lista: {len(wav) / SR:.1f} s de habla.")
    if len(wav) < SR * 6:
        print("Aviso: la muestra tiene poca habla; con 10-15 s la voz se parece más.")
    return dest


class FakeTTS:
    """Voz simulada para probar todo sin GPU (tonos con la duración aproximada del texto)."""
    sr = SR

    def generate(self, text: str, seed: int, exaggeration: float | None = None, voice: int = 0) -> np.ndarray:
        rng = np.random.default_rng(seed)
        dur = max(0.4, len(text) / 15)
        t = np.arange(int(dur * SR)) / SR
        base = 180 if voice == 0 else 300
        tone = 0.2 * np.sin(2 * np.pi * (base + 40 * rng.random()) * t) * (0.6 + 0.4 * np.sin(2 * np.pi * 3 * t))
        pad = np.zeros(int(SR * 0.35), dtype=np.float32)
        return np.concatenate([pad, tone.astype(np.float32), pad])


class ChatterboxVoice:
    def __init__(self, model: str, voice_wav: Path, exaggeration: float, cfg: float, temperature: float,
                 dialog_wav: Path | None = None):
        import torch

        self.torch = torch
        device = "cuda" if torch.cuda.is_available() else "cpu"
        if device == "cpu":
            print("Aviso: no hay GPU. En Colab: Entorno de ejecución → Cambiar tipo → GPU T4. Seguirá, pero muy lento.")
        self.model = self._load(model, device)
        self.sr = self.model.sr
        self.params = dict(exaggeration=exaggeration, cfg_weight=cfg, temperature=temperature)
        self.model.prepare_conditionals(str(voice_wav), exaggeration=exaggeration)
        # Con una segunda voz para los diálogos se guardan las dos «huellas» y se cambia entre ellas.
        self.conds = [self.model.conds]
        if dialog_wav:
            self.model.prepare_conditionals(str(dialog_wav), exaggeration=exaggeration)
            self.conds.append(self.model.conds)

    @staticmethod
    def _load(kind: str, device: str):
        from chatterbox.mtl_tts import ChatterboxMultilingualTTS

        if kind == "latam":
            try:
                from huggingface_hub import hf_hub_download, list_repo_files, snapshot_download

                ckpt = Path("/content/chatterbox-latam" if Path("/content").exists() else "chatterbox-latam")
                ckpt.mkdir(parents=True, exist_ok=True)
                base = Path(snapshot_download(BASE_REPO, allow_patterns=BASE_FILES))
                for f in base.iterdir():
                    shutil.copy(f, ckpt / f.name)
                files = list_repo_files(LATAM_REPO)
                weights = [f for f in files if f.endswith(".safetensors")]
                if not weights:
                    raise RuntimeError(f"el modelo latino no trae pesos ({files})")
                t3 = next((f for f in weights if "t3" in f.lower()), weights[0])
                for f in files:
                    if f == t3 or f.endswith((".pt", ".json")) and not f.startswith("."):
                        local = hf_hub_download(LATAM_REPO, f)
                        shutil.copy(local, ckpt / Path(f).name)
                print(f"Modelo latino: {t3}")
                return ChatterboxMultilingualTTS.from_local(ckpt, device, t3_model=Path(t3).name)
            except Exception as e:  # noqa: BLE001
                print(f"No pude cargar el modelo latino ({e}). Uso el multilingüe V3: el acento lo toma de tu muestra.")
        return ChatterboxMultilingualTTS.from_pretrained(device=device, t3_model="v3")

    def generate(self, text: str, seed: int, exaggeration: float | None = None, voice: int = 0) -> np.ndarray:
        self.model.conds = self.conds[min(voice, len(self.conds) - 1)]
        self.torch.manual_seed(seed)
        if self.torch.cuda.is_available():
            self.torch.cuda.manual_seed_all(seed)
        params = dict(self.params)
        if exaggeration is not None:
            params["exaggeration"] = exaggeration
        wav = self.model.generate(text, language_id="es", **params)
        return wav.squeeze(0).cpu().numpy().astype(np.float32)


def trim(wav: np.ndarray, sr: int) -> np.ndarray:
    """Quita el silencio del principio y del final (las pausas las pone el programa)."""
    if not len(wav):
        return wav
    frame = int(sr * 0.02)
    n = len(wav) // frame
    if n < 3:
        return wav
    energy = np.sqrt(np.mean(wav[: n * frame].reshape(n, frame) ** 2, axis=1))
    thr = max(1e-4, float(np.max(energy)) * 0.03)
    loud = np.where(energy > thr)[0]
    if not len(loud):
        return wav[:0]
    a = max(0, loud[0] * frame - int(sr * 0.03))
    b = min(len(wav), (loud[-1] + 1) * frame + int(sr * 0.08))
    out = wav[a:b].copy()
    fade = min(len(out) // 2, int(sr * 0.01))
    if fade:
        out[:fade] *= np.linspace(0, 1, fade, dtype=np.float32)
        out[-fade:] *= np.linspace(1, 0, fade, dtype=np.float32)
    return out


def level(wav: np.ndarray, sr: int, target_db: float = -20.0) -> np.ndarray:
    """Deja todas las frases con el mismo volumen (algunas salen más bajitas o más fuertes que otras)."""
    if len(wav) < sr // 10:
        return wav
    frame = int(sr * 0.05)
    n = len(wav) // frame
    rms = np.sqrt(np.mean(wav[: n * frame].reshape(n, frame) ** 2, axis=1))
    voiced = rms[rms > max(1e-4, float(np.max(rms)) * 0.1)]
    if not len(voiced):
        return wav
    now_db = 20 * math.log10(float(np.sqrt(np.mean(voiced ** 2))) + 1e-9)
    gain = 10 ** (max(-9.0, min(9.0, target_db - now_db)) / 20)
    return (wav * gain).astype(np.float32)


def synth_chunk(tts, text: str, seed: int, exaggeration: float | None = None, voice: int = 0) -> np.ndarray:
    """Genera un trozo y lo repite si sale demasiado corto o largo (señal de que la voz se enredó)."""
    expected = max(0.6, len(text) / 14.5)
    best, best_err = None, 1e9
    for attempt in range(3):
        wav = trim(tts.generate(text, seed + attempt * 7919, exaggeration, voice), tts.sr)
        dur = len(wav) / tts.sr
        ratio = dur / expected
        err = abs(math.log(max(ratio, 1e-3)))
        if err < best_err:
            best, best_err = wav, err
        # Las frases muy cortas (un nombre, «—¿Qué?») suelen salir algo más largas: se les da margen.
        if 0.45 <= ratio and dur <= 2.0 * expected + 1.5 and dur < 38:
            break
        print(f"   · reintento (duración {dur:.1f} s, esperaba ~{expected:.1f} s)")
    return best


# ─────────────────────────── armado ───────────────────────────

def slug(s: str) -> str:
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode()
    return re.sub(r"[^A-Za-z0-9]+", "_", s).strip("_")[:60] or "libro"


def sections_for(book: Book, chunks: list[Chunk]) -> list[dict]:
    first_chunk_of_para: dict[int, int] = {}
    for i, c in enumerate(chunks):
        first_chunk_of_para.setdefault(c.para, i)
    out, seen = [], set()
    for title, level, para in book.toc:
        idx = next((first_chunk_of_para[p] for p in range(para, len(book.paras)) if p in first_chunk_of_para), None)
        if idx is None or (idx, title) in seen:
            continue
        seen.add((idx, title))
        out.append({"title": title, "chunk": idx, "level": max(0, level - 1)})  # 0 = capítulo principal
    out.sort(key=lambda s: s["chunk"])
    if not out or out[0]["chunk"] > 0:
        out.insert(0, {"title": "Inicio", "chunk": 0, "level": 0})
    return out


def file_groups(sections: list[dict], chunks: list[Chunk], max_chunks: int = 450) -> list[tuple[int, int]]:
    """Un MP3 por capítulo de primer nivel; une capítulos muy cortos y parte los muy largos."""
    top = sorted({s["chunk"] for s in sections if s["level"] == 0} | {0})
    bounds = top + [len(chunks)]
    groups: list[tuple[int, int]] = []
    for a, b in zip(bounds, bounds[1:]):
        if a >= b:
            continue
        if groups and sum(len(c.speech) for c in chunks[groups[-1][0]:groups[-1][1]]) < 1500:
            groups[-1] = (groups[-1][0], b)
        else:
            groups.append((a, b))
    out = []
    for a, b in groups:
        while b - a > max_chunks:
            out.append((a, a + max_chunks))
            a += max_chunks
        out.append((a, b))
    return out


def parse_range(spec: str, n: int) -> set[int]:
    sel: set[int] = set()
    for part in spec.replace(" ", "").split(","):
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            sel.update(range(int(a or 1), int(b or n) + 1))
        else:
            sel.add(int(part))
    return {i - 1 for i in sel if 1 <= i <= n}


def run_workers(args, work: Path, needed: list[Path]) -> None:
    """Varios procesos con el modelo en la misma GPU: mientras uno espera, otro calcula."""
    missing = [p for p in needed if not p.exists()]
    if not missing:
        return
    n = max(1, min(args.procesos, 4, len(missing)))
    print(f"Generando {len(missing)} frases con {n} procesos en paralelo…")
    base = [sys.executable, "-u", os.path.abspath(__file__)] + [a for a in sys.argv[1:] if a]
    procs, logs = [], []
    for k in range(n):
        log = open(work / f"proceso_{k + 1}.log", "w")
        p = subprocess.Popen(base + ["--trabajo", f"{k}/{n}"], stdout=log, stderr=subprocess.STDOUT)
        procs.append(p)
        logs.append(log)
        # El siguiente arranca cuando este ya cargó el modelo (no se pelean la descarga ni la memoria).
        t0 = time.time()
        while p.poll() is None and time.time() - t0 < 900:
            if "LISTO" in (work / f"proceso_{k + 1}.log").read_text(errors="replace"):
                break
            time.sleep(3)
    t0, start_missing = time.time(), len(missing)
    while any(p.poll() is None for p in procs):
        time.sleep(10)
        left = sum(1 for p in missing if not p.exists())
        done = start_missing - left
        el = time.time() - t0
        eta = el / done * left if done else 0
        print(f"\r  {done}/{start_missing} frases · faltan ~{eta / 60:4.0f} min   ", end="", flush=True)
    print()
    for k, (p, log) in enumerate(zip(procs, logs)):
        log.close()
        if not p.returncode:
            (work / f"proceso_{k + 1}.log").unlink(missing_ok=True)
        else:
            tail = (work / f"proceso_{k + 1}.log").read_text(errors="replace")[-800:]
            print(f"Aviso: el proceso {k + 1} se detuvo (código {p.returncode}). Lo que falte se genera aquí.\n{tail}")


def build(args) -> None:
    import soundfile as sf

    book = extract(Path(args.libro))
    chunks = make_chunks(book)
    sections = sections_for(book, chunks)
    groups = file_groups(sections, chunks)
    title = args.titulo or book.title
    print(f"«{title}»: {len(book.paras)} párrafos, {len(chunks)} frases, {len(groups)} partes de audio.")

    if args.listar:
        for i, (a, b) in enumerate(groups, 1):
            # Varios capítulos cortos pueden ir en un mismo archivo: se nombran todos.
            names = [s["title"] for s in sections if a <= s["chunk"] < b and s["level"] == 0]
            name = " + ".join(n for n in names if n != "Inicio" or len(names) == 1)
            if not name or a not in {s["chunk"] for s in sections}:
                # La parte empieza a mitad de un capítulo largo que se partió en varios archivos.
                prev = [s["title"] for s in sections if s["chunk"] < a]
                if prev:
                    name = prev[-1] + " (continuación)"
            mins = sum(len(c.speech) for c in chunks[a:b]) / 14.5 / 60
            print(f"  {i:3d}. {name[:60]:60s} ~{mins:5.1f} min")
        return

    selected = parse_range(args.partes, len(groups)) if args.partes else set(range(len(groups)))
    out_dir = Path(args.salida)
    work = out_dir / slug(title)
    cache = work / "cache"
    cache.mkdir(parents=True, exist_ok=True)

    voice_wav = work / "voz.wav" if args.trabajo else prepare_voice(Path(args.voz), work / "voz.wav")
    voice_hash = hashlib.sha1(voice_wav.read_bytes()).hexdigest()[:10]
    dialog_wav = None
    if args.voz_dialogos:
        dialog_wav = work / "voz_dialogos.wav" if args.trabajo else prepare_voice(Path(args.voz_dialogos), work / "voz_dialogos.wav")
    dialog_hash = hashlib.sha1(dialog_wav.read_bytes()).hexdigest()[:10] if dialog_wav else ""
    _tts: list = []

    def get_tts():
        # El modelo se carga solo cuando hace falta (con varios procesos, lo cargan ellos).
        if not _tts:
            _tts.append(FakeTTS() if args.simular else
                        ChatterboxVoice(args.modelo, voice_wav, args.exageracion, args.cfg, args.temperatura, dialog_wav))
        return _tts[0]

    sr = SR
    key_base = f"{args.modelo}|{voice_hash}|{args.exageracion}|{args.cfg}|{args.temperatura}|{args.simular}"

    if args.prueba:
        text = args.prueba if isinstance(args.prueba, str) and args.prueba != "1" else " ".join(
            c.text for c in chunks[:6] if not book.paras[c.para].heading)[:400]
        print("Prueba:", text)
        speech = to_speech(text)
        wav = synth_chunk(tts, speech, 1234)
        out = work / f"prueba_{args.modelo}.wav"
        sf.write(out, level(wav, sr), sr)
        print(f"Listo: {out}")
        return

    def exag_for(c: Chunk) -> float | None:
        # Los diálogos se leen con algo más de emoción que la narración.
        return min(1.0, args.exageracion + args.dialogos) if c.dialog and args.dialogos > 0 else None

    def voice_for(c: Chunk) -> int:
        return 1 if dialog_wav and c.dialog else 0

    def cache_file(c: Chunk) -> Path:
        extra = f"|d{args.dialogos}" if exag_for(c) is not None else ""
        if voice_for(c):
            extra += f"|v{dialog_hash}"
        return cache / (hashlib.sha1(f"{key_base}{extra}|{c.speech}".encode()).hexdigest() + ".flac")

    if args.trabajo:
        # Proceso hijo: genera su parte de las frases que faltan y termina.
        k, n = (int(x) for x in args.trabajo.split("/"))
        todo = [i for g in sorted(selected) for i in range(*groups[g]) if not cache_file(chunks[i]).exists()]
        mine = todo[k::n]
        get_tts()
        print("LISTO", flush=True)
        for i in mine:
            cf = cache_file(chunks[i])
            if cf.exists():
                continue
            key = cf.stem
            tts = get_tts()
            wav = synth_chunk(tts, chunks[i].speech, int(key[:6], 16), exag_for(chunks[i]), voice_for(chunks[i]))
            tmp = cf.with_suffix(f".{k}.tmp")
            sf.write(tmp, np.clip(wav, -1, 1), tts.sr, format="FLAC", subtype="PCM_16")
            os.replace(tmp, cf)
        return

    if args.procesos > 1:
        run_workers(args, work, [cache_file(chunks[i]) for g in sorted(selected) for i in range(*groups[g])])

    total_chars = sum(len(chunks[i].speech) for g in selected for i in range(*groups[g]))
    done_chars, t0 = 0, time.time()
    files, timeline = [], {}
    audio_dir = work / "audio"
    audio_dir.mkdir(exist_ok=True)
    for gi, (a, b) in enumerate(groups):
        if gi not in selected:
            continue
        pieces, pos = [], 0
        for i in range(a, b):
            c = chunks[i]
            cf = cache_file(c)
            key = cf.stem
            if cf.exists():
                wav = sf.read(cf, dtype="float32")[0]
            else:
                tts = get_tts()
                wav = synth_chunk(tts, c.speech, int(key[:6], 16), exag_for(c), voice_for(c))
                sf.write(cf, np.clip(wav, -1, 1), sr, format="FLAC", subtype="PCM_16")
            done_chars += len(c.speech)
            wav = level(wav, sr)
            start = pos
            pieces.append(wav)
            pos += len(wav)
            timeline[i] = (len(files), start / sr, pos / sr)
            gap = np.zeros(int(sr * c.pause), dtype=np.float32)
            pieces.append(gap)
            pos += len(gap)
            if (i - a) % 10 == 0 or i == b - 1:
                el = time.time() - t0
                frac = done_chars / max(1, total_chars)
                eta = el / frac - el if frac > 0.02 else 0
                print(f"\r  parte {gi + 1}/{len(groups)} · {frac * 100:5.1f}% · faltan ~{eta / 60:4.0f} min   ",
                      end="", flush=True)
        audio = np.concatenate(pieces) if pieces else np.zeros(1, dtype=np.float32)
        peak = float(np.max(np.abs(audio))) or 1.0
        if peak > 0.99:  # las frases ya vienen niveladas; solo se evita que algo recorte
            audio = audio / peak * 0.99
        audio = audio.astype(np.float32)
        name = f"audio/{gi + 1:03d}.mp3"
        ffmpeg("-f", "f32le", "-ar", str(sr), "-ac", "1", "-i", "pipe:0",
               "-af", "highpass=f=70,acompressor=threshold=-24dB:ratio=2:attack=15:release=250,alimiter=limit=0.93",
               "-ar", str(sr), "-c:a", "libmp3lame", "-b:a", "80k",
               str(work / name), data=audio.tobytes())
        files.append({"name": name, "duration": round(len(audio) / sr, 3)})
    print()

    kept = sorted(timeline)
    remap = {old: new for new, old in enumerate(kept)}
    manifest = {
        "format": "audiolibro", "version": VERSION, "title": title, "author": book.author,
        "voice": args.nombre_voz, "model": "simulada" if args.simular else f"chatterbox-{args.modelo}",
        "files": files,
        "sections": [{**s, "chunk": remap[s["chunk"]]} for s in sections if s["chunk"] in remap],
        "chunks": [{"text": chunks[i].text, "file": timeline[i][0], "start": round(timeline[i][1], 3),
                    "end": round(timeline[i][2], 3), "para": chunks[i].para} for i in kept],
    }
    if not manifest["sections"] or manifest["sections"][0]["chunk"] != 0:
        manifest["sections"].insert(0, {"title": "Inicio", "chunk": 0, "level": 0})
    suffix = "" if len(selected) == len(groups) else "_partes_" + re.sub(r"[^0-9]+", "_", args.partes).strip("_")
    zpath = out_dir / f"{slug(title)}{suffix}.audiolibro.zip"
    # Sin compresión: el MP3 ya está comprimido y así la app lo lee por pedazos sin cargarlo entero.
    with zipfile.ZipFile(zpath, "w", compression=zipfile.ZIP_STORED) as z:
        z.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False))
        for f in files:
            z.write(work / f["name"], f["name"])
    if len(selected) == len(groups) and not args.conservar:
        shutil.rmtree(cache, ignore_errors=True)  # ya no hace falta: libera espacio en Drive
        shutil.rmtree(audio_dir, ignore_errors=True)
    hours = sum(f["duration"] for f in files) / 3600
    print(f"Audiolibro listo: {zpath}  ({zpath.stat().st_size / 1e6:.0f} MB, {hours:.1f} h)")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--libro", required=True, help="PDF, EPUB o TXT")
    ap.add_argument("--voz", required=True, help="muestra de voz (wav, mp3, ogg/opus de WhatsApp, m4a)")
    ap.add_argument("--salida", default="salida")
    ap.add_argument("--modelo", choices=["latam", "v3"], default="latam")
    ap.add_argument("--titulo", default="")
    ap.add_argument("--nombre-voz", default="Voz clonada")
    ap.add_argument("--partes", default="", help="ej. 1-3 o 1,4,7 (por defecto, todo el libro)")
    ap.add_argument("--listar", action="store_true", help="solo muestra las partes y su duración")
    ap.add_argument("--prueba", nargs="?", const="1", default="", help="genera solo una muestra corta")
    ap.add_argument("--exageracion", type=float, default=0.5)
    ap.add_argument("--cfg", type=float, default=0.5)
    ap.add_argument("--temperatura", type=float, default=0.8)
    ap.add_argument("--conservar", action="store_true", help="no borra la caché al terminar")
    ap.add_argument("--simular", action="store_true", help="sin GPU: voz de prueba para revisar el armado")
    ap.add_argument("--dialogos", type=float, default=0.0, help="emoción extra en los diálogos (0 = igual que la narración)")
    ap.add_argument("--voz-dialogos", default="", help="otra muestra de voz para lo que dicen los personajes")
    ap.add_argument("--procesos", type=int, default=1, help="procesos con el modelo en paralelo (2 suele ir más rápido)")
    ap.add_argument("--diccionario", default="", help="«Palabra = como se lee; …» o un archivo con una regla por línea")
    ap.add_argument("--trabajo", default="", help=argparse.SUPPRESS)
    args = ap.parse_args(argv)
    load_lexicon(args.diccionario)
    build(args)


if __name__ == "__main__":
    main()
