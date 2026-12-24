#!/usr/bin/env python3
"""Arma Audiolibro_voz_clonada.ipynb con el código de audiolibro_colab.py adentro.

Ejecuta `python3 colab/make_notebook.py` después de cambiar audiolibro_colab.py.
"""
import json
from pathlib import Path

here = Path(__file__).parent
code = (here / "audiolibro_colab.py").read_text()
server = (here / "servidor_colab.py").read_text()


def md(text):
    return {"cell_type": "markdown", "metadata": {}, "source": text.strip("\n").splitlines(True)}


def py(text, title=None, hidden=False):
    meta = {}
    if title:
        meta["cellView"] = "form"
    if hidden:
        meta["jupyter"] = {"source_hidden": True}
    return {"cell_type": "code", "metadata": meta, "execution_count": None, "outputs": [],
            "source": text.strip("\n").splitlines(True)}


cells = [
    md("""
# 🎧 Audiolibro con tu voz

Este cuaderno convierte un libro (PDF, EPUB o TXT) en un audiolibro **leído con la voz que tú elijas**:
la tuya o la de un narrador que te guste, con **acento latino**. Usa el modelo libre *Chatterbox* con su versión
para español de Latinoamérica, en la GPU gratis de Google.

**Cómo se usa** (toca ▶ en cada paso, en orden):

1. **Preparar**: instala todo (unos 5 minutos la primera vez).
2. **Tu voz**: sube una muestra de 10 a 20 segundos. Sirve una **nota de voz de WhatsApp** leyendo algo con calma,
   sin música ni ruido de fondo.
3. **El libro**: sube el PDF, EPUB o TXT.
4. **Probar**: escucha una muestra de 20 segundos y ajusta si hace falta.
5. **Generar**: crea el audiolibro y lo guarda en tu Google Drive, en la carpeta **Audiolibros**.

Luego, en el celular: abre Drive, descarga el archivo `…audiolibro.zip`, y en la app Audiolibro toca **+** y escógelo.

> Antes de empezar: menú **Entorno de ejecución → Cambiar tipo de entorno de ejecución → GPU T4**.
>
> Si Colab se desconecta, vuelve a ejecutar los pasos: lo ya generado queda guardado en Drive y sigue donde iba.
"""),
    md("## 1. Preparar"),
    py("""
#@title ▶ Preparar (GPU, Drive e instalación)
import subprocess, sys, os
gpu = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader"],
                     capture_output=True, text=True).stdout.strip()
print("GPU:", gpu or "❌ NO HAY GPU — cámbiala en Entorno de ejecución → Cambiar tipo → GPU T4")

from google.colab import drive
drive.mount("/content/drive")
SALIDA = "/content/drive/MyDrive/Audiolibros"
os.makedirs(SALIDA, exist_ok=True)

print("Instalando (tarda unos minutos)…")
# chatterbox fija torch==2.6.0; el torchvision que trae Colab es para otro torch y rompe
# transformers con «operator torchvision::nms does not exist». 0.21.0 es el que va con torch 2.6.0.
r = subprocess.run([sys.executable, "-m", "pip", "install", "-q", "git+https://github.com/resemble-ai/chatterbox.git@ab55923c27757c90cfcc407baa57dc25a7d25217",
                    "torchvision==0.21.0", "pymupdf", "num2words", "soundfile"], capture_output=True, text=True)
if r.returncode:
    print(r.stdout[-1500:], r.stderr[-1500:])
else:
    print("✅ Listo. Sigue con el paso 2.")

def desde_drive(valor, prefijo):
    # Acepta un enlace de Drive, una ruta dentro de "Mi unidad" o solo el nombre del archivo.
    import re, glob, io
    valor = valor.strip().strip('"').strip("'")
    m = re.search(r"/d/([\\w-]{20,})", valor) or re.search(r"[?&]id=([\\w-]{20,})", valor)
    if m:
        fid = m.group(1)
        try:
            from google.colab import auth
            from googleapiclient.discovery import build
            from googleapiclient.http import MediaIoBaseDownload
            auth.authenticate_user()
            api = build("drive", "v3")
            nombre = api.files().get(fileId=fid, fields="name", supportsAllDrives=True).execute()["name"]
            destino = f"/content/{prefijo}_" + nombre.replace(" ", "_")
            with io.FileIO(destino, "wb") as f:
                baja = MediaIoBaseDownload(f, api.files().get_media(fileId=fid, supportsAllDrives=True))
                listo = False
                while not listo:
                    _, listo = baja.next_chunk()
            print("Descargado de Drive:", nombre)
            return destino
        except Exception as e:
            raise SystemExit(f"❌ No pude abrir ese enlace de Drive ({e}). Revisa que el archivo sea tuyo o esté compartido.")
    ruta = "/content/drive/MyDrive/" + valor.lstrip("/")
    if os.path.isfile(ruta):
        return ruta
    nombre = os.path.basename(valor)
    hallados = glob.glob("/content/drive/MyDrive/**/" + glob.escape(nombre), recursive=True)
    if hallados:
        print("Encontrado en:", hallados[0])
        return hallados[0]
    raise SystemExit(f"❌ No encontré «{valor}» en tu Drive. Pega el enlace de compartir o deja el campo vacío para subirlo.")

def correr(args):
    # Ejecuta el generador en un proceso aparte y muestra su avance en vivo.
    p = subprocess.Popen([sys.executable, "-u", *args], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    while chunk := p.stdout.read1(4096):
        sys.stdout.write(chunk.decode(errors="replace"))
        sys.stdout.flush()
    if p.wait():
        print(f"\\n❌ Se detuvo (código {p.returncode}). Revisa el mensaje de arriba.")
    return p.returncode
""", title=True),
    py("%%writefile /content/audiolibro_colab.py\n" + code, hidden=True),
    py("%%writefile /content/servidor_colab.py\n" + server, hidden=True),
    md("## 2. Tu voz"),
    py("""
#@title ▶ Subir la muestra de voz
#@markdown Una grabación de **10 a 20 s** hablando con calma (wav, mp3, m4a u .ogg/.opus de WhatsApp).
#@markdown Si ya está en Drive, pega aquí su **enlace de compartir** o su nombre (por ejemplo `mi_voz.ogg`) y no te pedirá subirla.
voz_en_drive = ""  #@param {type:"string"}
nombre_voz = "Mi voz"  #@param {type:"string"}
#@markdown La voz queda guardada en **Drive → Audiolibros → voces** con su nombre: la próxima vez basta escribir el mismo nombre y no hay que subir nada.
import glob, shutil
from google.colab import files
VOCES = SALIDA + "/voces"
os.makedirs(VOCES, exist_ok=True)
guardada = "".join(ch if ch.isalnum() else "_" for ch in nombre_voz.strip()) or "voz"
previas = glob.glob(f"{VOCES}/{guardada}.*")
if voz_en_drive.strip():
    VOZ = desde_drive(voz_en_drive, "voz")
elif previas:
    VOZ = previas[0]
    print("Uso la voz guardada:", os.path.basename(VOZ), "(para cambiarla, borra ese archivo o usa otro nombre)")
else:
    subida = files.upload()
    nombre = next(iter(subida))
    VOZ = "/content/voz_" + nombre.replace(" ", "_")
    os.replace(nombre, VOZ)
if not VOZ.startswith(VOCES):
    destino = f"{VOCES}/{guardada}{os.path.splitext(VOZ)[1].lower() or '.wav'}"
    for viejo in previas:
        os.remove(viejo)
    shutil.copy(VOZ, destino)
    VOZ = destino
otras = sorted(os.path.splitext(os.path.basename(f))[0] for f in glob.glob(VOCES + "/*"))
print("Voces guardadas:", ", ".join(otras))
print("Muestra:", VOZ)
from IPython.display import Audio, display
display(Audio(filename=VOZ))
""", title=True),
    md("## 3. El libro"),
    py("""
#@title ▶ Subir el libro
#@markdown PDF, EPUB o TXT. Si ya está en Drive, pega su **enlace de compartir** o su nombre (por ejemplo `novela.epub`).
libro_en_drive = ""  #@param {type:"string"}
titulo = ""  #@param {type:"string"}
#@markdown *(deja el título vacío para usar el del libro)*
if libro_en_drive.strip():
    LIBRO = desde_drive(libro_en_drive, "libro")
else:
    subida = files.upload()
    nombre = next(iter(subida))
    LIBRO = "/content/libro_" + nombre.replace(" ", "_")
    os.replace(nombre, LIBRO)
BASE = ["/content/audiolibro_colab.py", "--libro", LIBRO, "--voz", VOZ, "--salida", SALIDA,
        "--nombre-voz", nombre_voz] + (["--titulo", titulo] if titulo.strip() else [])
_ = correr(BASE + ["--listar"])  # «_ =» para que Colab no imprima el 0 que devuelve
""", title=True),
    md("## 4. Probar la voz"),
    py("""
#@title ▶ Escuchar una muestra
#@markdown **Modelo**: `v3` es el multilingüe (el acento lo toma de tu muestra); `latam` es el entrenado para español de Latinoamérica.
modelo = "v3"  #@param ["v3", "latam"]
#@markdown **Expresividad**: más alto = más emoción y algo más rápido. Para narrar, 0.4 a 0.6.
expresividad = 0.5  #@param {type:"slider", min:0.25, max:1.0, step:0.05}
#@markdown **Fidelidad al ritmo**: más bajo = habla más pausada y natural; si suena apurado, bájalo a 0.3.
ritmo = 0.5  #@param {type:"slider", min:0.0, max:1.0, step:0.05}
#@markdown **Variación**: más alto = menos monótono, pero puede equivocarse más.
variacion = 0.8  #@param {type:"slider", min:0.4, max:1.2, step:0.05}
texto_de_prueba = ""  #@param {type:"string"}
#@markdown *(vacío = lee el comienzo del libro)*
#@markdown **Diccionario**: cómo leer nombres raros, separados por `;`. Ejemplo: `Celes = Séles; Rio = Ríio`.
diccionario = ""  #@param {type:"string"}
#@markdown **Diálogos más expresivos**: emoción extra para lo que dicen los personajes (líneas con raya «—»). 0 = igual que la narración.
dialogos = 0.15  #@param {type:"slider", min:0.0, max:0.4, step:0.05}
#@markdown **Otra voz para los diálogos** (opcional): el nombre de otra voz guardada en *Audiolibros → voces*
#@markdown (súbela antes en el paso 2 con otro nombre). Lo que dicen los personajes sale con esa voz y la narración con la tuya.
voz_dialogos = ""  #@param {type:"string"}
AJUSTES = ["--modelo", modelo, "--exageracion", str(expresividad), "--cfg", str(ritmo), "--temperatura", str(variacion),
           "--dialogos", str(dialogos)]
if voz_dialogos.strip():
    _vd = "".join(ch if ch.isalnum() else "_" for ch in voz_dialogos.strip())
    _hall = glob.glob(f"{VOCES}/{_vd}.*")
    if _hall:
        AJUSTES += ["--voz-dialogos", _hall[0]]
        print("Diálogos con la voz:", os.path.basename(_hall[0]))
    else:
        print(f"⚠️ No encontré la voz «{voz_dialogos}» en Audiolibros/voces. Los diálogos irán con tu voz.")
if diccionario.strip():
    AJUSTES += ["--diccionario", diccionario]
prueba = ["--prueba", texto_de_prueba] if texto_de_prueba.strip() else ["--prueba"]
if correr(BASE + AJUSTES + prueba) == 0:
    import glob
    ultima = max(glob.glob(SALIDA + "/*/prueba_*.wav"), key=os.path.getmtime)
    display(Audio(filename=ultima))
""", title=True),
    md("## 5. Generar el audiolibro"),
    py("""
#@title ▶ Generar
#@markdown Deja **partes** vacío para todo el libro, o pon por ejemplo `1-2` para probar con los primeros capítulos.
#@markdown En una GPU T4 gratis tarda más o menos lo mismo que dura el audio (un libro de 8 h ≈ 6 a 10 h).
#@markdown Si se corta, ejecuta otra vez este paso: sigue donde iba.
partes = ""  #@param {type:"string"}
#@markdown **Procesos en paralelo**: varias copias del modelo trabajando a la vez en la GPU. `auto` = 2 en T4, 3 en L4/A100.
procesos = "auto"  #@param ["auto", "1", "2", "3"]
if procesos == "auto":
    mem = subprocess.run(["nvidia-smi", "--query-gpu=memory.total", "--format=csv,noheader,nounits"],
                         capture_output=True, text=True).stdout.strip().split("\\n")[0]
    ram = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 2**30
    n = 1 if not mem else (2 if float(mem) < 20000 else 3)
    procesos = str(max(1, min(n, int(ram // 5))))
print("Procesos en paralelo:", procesos)
#@markdown **Aviso al celular** (opcional): instala la app gratis **ntfy** en el celular, suscríbete a un tema con un nombre
#@markdown difícil de adivinar (por ejemplo `audiolibro-cristian-7f3k`) y escríbelo aquí. Te llega una notificación al terminar.
aviso_ntfy = ""  #@param {type:"string"}
import time as _t
_inicio = _t.time()
extra = (["--partes", partes] if partes.strip() else []) + ["--procesos", procesos]
_codigo = correr(BASE + AJUSTES + extra)
if _codigo == 0:
    print("\\n📱 En el celular: Drive → Audiolibros → toca el .zip → Abrir con → Audiolibro.")
if aviso_ntfy.strip():
    import urllib.request
    _min = round((_t.time() - _inicio) / 60)
    _msg = (f"Listo en {_min} min. Está en Drive → Audiolibros." if _codigo == 0
            else f"Se detuvo tras {_min} min (código {_codigo}). Vuelve a ejecutar el paso 5: sigue donde iba.")
    try:
        urllib.request.urlopen(urllib.request.Request(
            "https://ntfy.sh/" + aviso_ntfy.strip(), data=_msg.encode(), method="POST",
            headers={"Title": "Audiolibro listo" if _codigo == 0 else "Audiolibro: se detuvo", "Tags": "headphones"}), timeout=15)
        print("🔔 Aviso enviado al celular.")
    except Exception as e:
        print("No pude enviar el aviso:", e)
""", title=True),
    md("""
## 6. Voz en vivo para la app (opcional)

En vez de generar el libro entero, la app **le pide cada frase a este Colab** mientras escuchas: abres cualquier
libro en la app, eliges **Voz → Voz de Colab** y suena con tu voz clonada. No hay que pasar archivos.

Necesitas haber corrido los pasos **1 y 2** (el 3 no hace falta). Usa los ajustes del paso 4 si lo corriste.
Deja esta celda corriendo y la pestaña abierta mientras escuchas; para parar, toca ⏹.
"""),
    py("""
#@title ▶ Encender la voz en vivo
#@markdown **Código de la app**: en la app ve a **Ajustes → Voz de Colab** y copia aquí el código que aparece
#@markdown (empieza por `audiolibro-`). Con eso la app encuentra este Colab sola cada vez que lo enciendas.
codigo_app = ""  #@param {type:"string"}
#@markdown **Copias del modelo**: más copias = la app espera menos entre frases. `auto` = 2 en T4, 3 en L4/A100.
copias = "auto"  #@param ["auto", "1", "2", "3"]
if copias == "auto":
    mem = subprocess.run(["nvidia-smi", "--query-gpu=memory.total", "--format=csv,noheader,nounits"],
                         capture_output=True, text=True).stdout.strip().split("\\n")[0]
    copias = "1" if not mem else ("2" if float(mem) < 20000 else "3")
try:
    AJUSTES
except NameError:
    AJUSTES = ["--modelo", "v3"]
VIVO = ["/content/servidor_colab.py", "--voz", VOZ, "--nombre-voz", nombre_voz, "--instancias", copias,
        "--cache", SALIDA + "/vivo"] + AJUSTES + (["--tema", codigo_app.strip()] if codigo_app.strip() else [])
_ = correr(VIVO)
""", title=True),
    md("""
### Consejos

- **La voz no se parece**: graba otra muestra más limpia (sin eco, cerca del micrófono) de unos 15 s.
- **Habla muy rápido o atropellado**: baja *Fidelidad al ritmo* a 0.3.
- **Suena plano**: sube *Expresividad* a 0.6–0.7, o *Diálogos más expresivos* a 0.25.
- **Si ya generaste partes con diálogos en 0**: déjalo en 0 para ese libro; si lo cambias, se vuelven a generar los diálogos.
- **Se inventa palabras o repite**: baja *Variación* a 0.6. El programa ya repite solo las frases que salen raras.
- **Nombres mal leídos**: escríbelos en *Diccionario* (paso 4), por ejemplo `Celes = Séles`.
- **Dos voces**: para que los diálogos los lea otra persona, sube su muestra en el paso 2 con otro nombre
  (por ejemplo `Narradora`), vuelve a subir la tuya, y en el paso 4 escribe ese nombre en *Otra voz para los diálogos*.
- **Más rápido**: usa GPU L4 y deja *Procesos en paralelo* en `auto`. Si sale «out of memory», pon `1`.
- **Colab gratis** da varias horas de GPU al día. Para libros largos genera por partes (`1-5`, luego `6-10`…) y al final
  deja *partes* vacío: junta todo sin volver a generar lo que ya está.
- **Voz en vivo con pausas largas entre frases**: usa GPU L4 o sube *Copias del modelo*. Lo que ya escuchaste queda
  guardado en Drive (`Audiolibros/vivo`) y la segunda vez suena al instante.
- Usa voces tuyas o de personas que te den permiso. Es para tu uso personal.
"""),
]

nb = {
    "nbformat": 4, "nbformat_minor": 0,
    "metadata": {"colab": {"provenance": [], "gpuType": "T4", "toc_visible": True},
                 "accelerator": "GPU", "kernelspec": {"name": "python3", "display_name": "Python 3"},
                 "language_info": {"name": "python"}},
    "cells": cells,
}
(here / "Audiolibro_voz_clonada.ipynb").write_text(json.dumps(nb, ensure_ascii=False, indent=1))

# ─────────── cuaderno de mantenimiento: la voz del celular ───────────
trainer = (here / "entrenar_voz_celular.py").read_text()
cells2 = [
    md("""
# 📱 Entrenar la voz del celular

Cuaderno de mantenimiento (lo corre quien administra el servidor, no el usuario de la app).
Graba ~1.500 frases con la voz clonada (Chatterbox) y con ellas ajusta una voz Piper liviana que la app usa
sin internet. Al final deja `voz_celular.tar.bz2` en Drive (`Audiolibros/voz_celular`) para subirlo al servidor:

    curl -H "X-Clave: <clave>" --data-binary @voz_celular.tar.bz2 http://<servidor>:8765/voz-celular

Usa GPU **L4**. Si Colab se desconecta, vuelve a correr la celda 2: sigue donde iba.
"""),
    py("%%writefile /content/audiolibro_colab.py\n" + code, hidden=True),
    py("%%writefile /content/entrenar_voz_celular.py\n" + trainer, hidden=True),
    py("""
#@title 1. Preparar (Drive e instalación)
import subprocess, sys, glob
from google.colab import drive
drive.mount("/content/drive")
print(subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader"], capture_output=True, text=True).stdout)
subprocess.run(["apt-get", "install", "-y", "-qq", "ffmpeg", "espeak-ng", "build-essential", "cmake", "ninja-build"], check=False)
r = subprocess.run([sys.executable, "-m", "pip", "install", "-q", "git+https://github.com/resemble-ai/chatterbox.git@ab55923c27757c90cfcc407baa57dc25a7d25217",
                    "torchvision==0.21.0", "pymupdf", "num2words", "soundfile", "onnx", "huggingface_hub"], capture_output=True, text=True)
print(r.stdout[-1500:], r.stderr[-1500:])
""", title=True),
    py("""
#@title 2. Entrenar (horas; se puede cortar y seguir)
nombre_voz = "Mi voz"  #@param {type:"string"}
frases = 1500  #@param {type:"integer"}
epocas = 600  #@param {type:"integer"}
import glob, subprocess, sys
BASE = "/content/drive/MyDrive/Audiolibros"
VOZ = (sorted(glob.glob(f"{BASE}/voces/{nombre_voz}.*")) or [""])[0]
assert VOZ, f"No encontré la voz «{nombre_voz}» en {BASE}/voces"
cmd = [sys.executable, "/content/entrenar_voz_celular.py", "--voz", VOZ, "--trabajo", f"{BASE}/voz_celular",
       "--libros", f"{BASE}/libros", "--frases", str(frases), "--epocas", str(epocas)]
p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
for line in p.stdout:
    print(line, end="")
print("Terminó con código", p.wait())
""", title=True),
    py("""
#@title 3. Solo exportar (con lo entrenado hasta ahora)
import subprocess, sys, glob
BASE = "/content/drive/MyDrive/Audiolibros"
VOZ = sorted(glob.glob(f"{BASE}/voces/*.*"))[0]
subprocess.run([sys.executable, "/content/entrenar_voz_celular.py", "--voz", VOZ, "--trabajo", f"{BASE}/voz_celular", "--solo-exportar"])
""", title=True),
]
nb2 = {**nb, "metadata": {**nb["metadata"], "colab": {"provenance": [], "gpuType": "L4"}}, "cells": cells2}
(here / "Entrenar_voz_celular.ipynb").write_text(json.dumps(nb2, ensure_ascii=False, indent=1))
print("ok")
