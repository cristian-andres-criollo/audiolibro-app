# Trabajo Investigación 8 — Memoria del cuaderno de Colab

Esta es la memoria de trabajo **solo para el cuaderno de Colab** del proyecto Audiolibro.
La lee cualquier sesión de Claude que vaya a probar o arreglar el cuaderno. Actualícela al
final de cada sesión (sección «Bitácora»), súbala a Git, y así la otra sesión sabe dónde quedó todo.

## Quién y cómo
- El dueño escribe en español de Colombia y se le trata de **usted**. Es una app personal, solo para él.
- Hay dos sesiones de Claude:
  - **Sesión en la nube** (la usa desde el celular): escribe el código, hace commits y pushes.
    No puede abrir Colab, Hugging Face ni su navegador.
  - **Sesión local en su PC con Windows** (Claude Code en la app de escritorio, con la extensión Claude en Chrome):
    abre Colab en Chrome, corre las celdas, lee los errores y corrige. **No usa Remote Control.**
- Los **permisos de Google** (montar Drive, autorizar la cuenta) los acepta **siempre él mismo**. No los aceptes por él.
- **No pongas en este archivo enlaces a su voz ni datos personales: el repositorio es público por ahora.**

## Dónde está todo
- Repo: `cristian-andres-criollo/audiolibro-app`, rama **`fase-1-app-android`**.
- Cuaderno (Colab lo abre directo desde GitHub):
  https://colab.research.google.com/github/cristian-andres-criollo/audiolibro-app/blob/fase-1-app-android/colab/Audiolibro_voz_clonada.ipynb
- `colab/audiolibro_colab.py`: el generador (es lo que hay que arreglar).
- `colab/make_notebook.py`: arma el `.ipynb` metiendo adentro el `.py`.
  **Nunca edites el `.ipynb` a mano**: cambia el `.py` o `make_notebook.py` y luego corre
  `python3 colab/make_notebook.py`. Haz commit de los tres archivos juntos.
- Prueba sin GPU del armado completo:
  `python3 colab/audiolibro_colab.py --libro algo.txt --voz voz.wav --salida /tmp/s --simular`
- Salida en su Drive: `Mi unidad/Audiolibros/` (caché FLAC para reanudar + `<titulo>.audiolibro.zip`).

## Qué hace el cuaderno (celdas)
1. **Preparar**: revisa la GPU, monta Drive y hace `pip install` de chatterbox (fijado al commit
   `ab55923c27757c90cfcc407baa57dc25a7d25217`; la versión 0.1.7 de PyPI NO sirve porque no trae `t3_model`),
   pymupdf, num2words y soundfile. Define `correr(args)` y `desde_drive(valor, prefijo)`.
2. **Tu voz**: el campo `voz_en_drive` acepta un enlace de compartir de Drive (lo descarga con la API de Drive
   tras `auth.authenticate_user()`), un nombre de archivo (lo busca en todo Mi unidad) o nada (botón de subir).
   La muestra ideal es de 10 a 20 s, con calma y sin ruido.
3. **El libro**: igual que la voz (PDF, EPUB o TXT) y luego `--listar`.
4. **Probar la voz**: `--prueba` con controles de modelo (`latam`/`v3`), expresividad, cfg y temperatura.
5. **Generar**: `--partes` (vacío = todo el libro). Si Colab se corta, se reanuda desde la caché en Drive.
6. Consejos.

El `.audiolibro.zip` se importa en la app con el botón **+**.

## Riesgos conocidos (sin probar todavía con el modelo real)
- El modelo `ResembleAI/Chatterbox-Multilingual-es-mx-latam` se carga con `list_repo_files` + `from_local`,
  con respaldo a `from_pretrained(t3_model="v3")`. **Nunca se ha corrido de verdad**: Hugging Face está
  bloqueado en la sesión de la nube. Es lo primero que puede fallar.
- El proyecto Chatterbox está archivado (MIT). Si el commit fijado deja de instalar, busca otro commit cercano.
- `synth_chunk` reintenta hasta 3 veces si la duración no cuadra con el texto (relación fuera de 0.45–2.0, o ≥ 38 s).
- Preferencias de GPU: tiene Colab **Pro**. Use **T4** para probar y **L4** para libros largos. No use A100.

## Cómo trabajar (sesión local)
1. `git pull` en la rama `fase-1-app-android` antes de empezar.
2. Abre el enlace del cuaderno en Chrome. Recarga la página para tomar la última versión.
3. Corre una celda a la vez. Si sale un error rojo, copia el texto completo.
4. Arregla en `colab/audiolibro_colab.py` o `colab/make_notebook.py`, prueba con `--simular` si aplica,
   regenera el `.ipynb`, haz commit y push, recarga Colab y repite.
5. Al terminar, anota en la Bitácora qué funcionó, qué falló y qué falta. Haz commit y push.

## Bitácora
- **2026-12-13 (nube)**: primer intento del dueño. La celda 2 falló con `FileNotFoundError` porque pegó un
  enlace de Drive y el campo solo aceptaba rutas. Se agregó `desde_drive()` (commit `a0d41f5`).
  **Pendiente**: correr las celdas 1 a 4 con el modelo real y escuchar la muestra.
- **2026-12-13 (local, Chrome, T4)**: primera corrida real de las celdas 1 a 4.
  - Celda 1: bien (Tesla T4, Drive montado). Ojo: también hay que correr la celda oculta `%%writefile`.
    Cada vez que se recarga el cuaderno Colab vuelve a mostrar «Google no creó este notebook»: lo acepta el dueño.
  - Celda 2: el enlace de compartir de Drive funcionó (pide «acceder a tus credenciales», lo acepta el dueño).
    Una nota de 56 s se recorta sola a 14 s de habla.
  - Celda 3: un PDF de novela ligera → 2069 párrafos, 2533 frases, 10 partes. **Detalles por arreglar**:
    la parte 2 es la página del índice del PDF (título con «........», ~4 min de audio basura) y las partes 4 y 9
    salen sin título. Además la celda imprime un `0` suelto al final (el valor que devuelve `correr`).
  - Celda 4: falló con `RuntimeError: operator torchvision::nms does not exist` (chatterbox baja torch a 2.6.0
    y el torchvision de Colab queda desfasado). **Arreglado** fijando `torchvision==0.21.0` en el pip de la celda 1
    (commit `bdc1369`). Con eso el modelo `latam` (`t3_es_mx_latam.safetensors`) se descargó y cargó bien vía
    `list_repo_files` + `from_local`, y generó `prueba.wav` de 21 s en ~20 s en la T4.
    Avisos sin importancia: HF sin token, `LoRACompatibleLinear` y `sdp_kernel` obsoletos.
  - Con `v3` (`from_pretrained`, 6 archivos de HF) también funcionó: `prueba.wav` de 20 s. Ambos modelos
    escriben el mismo `prueba.wav`, así que la muestra anterior se pierde al cambiar de modelo.
  - **Decisión del dueño: se queda con `v3`.** Quedó como valor por defecto de la celda 4.
  - Celda 3 **arreglada** (commits `c3911dc` y `ee16cac`). Causa: el PDF no trae marcadores (`get_toc()` vacío),
    así que los capítulos salen del tamaño de letra; la página «TABLA DE CONTENIDO» tiene líneas tipo
    «Capítulo I … ........ 7» y la del «Epílogo» se tomaba como capítulo. Además el índice era corto y se
    fusionaba con el Prólogo (por eso la parte 2 mezclaba índice + Prólogo). Las partes «sin título» eran la
    segunda mitad de capítulos largos (más de 450 frases se parten en otro MP3).
    Ahora `drop_index_pages()` quita las líneas con puntos guía + número de página y el título del índice;
    `--listar` nombra todos los capítulos de una parte y pone «(continuación)» a las mitades. Con el PDF real:
    9 partes, sin índice, «INTRODUCCIÓN DE PERSONAJES + Prólogo: Determinación» en la primera.
    También se quitó el `0` suelto de la celda 3.
  - Truco de diagnóstico: se puede agregar una celda temporal en Colab (no se guarda en GitHub) y bajar el `.py`
    nuevo desde `raw.githubusercontent.com/…/<commit>/colab/audiolibro_colab.py` sin recargar el cuaderno.
  - Celda 5 con `1-2` y `v3` (exp. 0.5, cfg 0.5, temp. 0.8): **funcionó** en la T4. 506 frases en ~1 h 38 min
    (≈ 11–12 s por frase; ~0,8× tiempo real), 13 reintentos, sin errores. Resultado:
    `Audiolibros/Seirei_Gensouki_Volumen_10_WP_partes_1_2.audiolibro.zip` (39 MB, 1,3 h): `001.mp3` 5,2 min,
    `002.mp3` 75 min; manifest con 3 secciones (Introducción, Prólogo, Capítulo I) y tiempos por frase.
    Con ese ritmo el libro entero (~6,8 h de audio) tardaría ~8 h en T4: para libros largos use L4.
  - Los reintentos se concentran en frases muy cortas (nombres sueltos de la introducción): con texto de
    < 1,5 s esperado, el modelo saca 2–5 s y no cumple la relación ≤ 2,0. Si molesta, dar más margen a las
    frases cortas en `synth_chunk` (por ejemplo `dur <= 2 * expected + 1.5`).
  - El dueño importó el `.zip` en la app y **suena bien** con `v3` y los ajustes por defecto.
  - **Cambio en la app (pedido por el dueño, hecho desde la sesión local)**: «Abrir con Audiolibro».
    `AndroidManifest.xml` acepta VIEW/SEND de zip (y octet-stream, que usa Drive); `ReaderPlugin` copia el
    archivo a `cache/incoming` y emite `incomingFile` (retenido hasta que la web escuche); `main.ts`
    (`listenIncomingFiles`) lo baja con `convertFileSrc` y llama a `importFile`, que lo abre. Así en Drive basta
    tocar el `.zip` → Abrir con → Audiolibro. Se descartó por ahora la sincronización automática con Drive
    (pide credenciales OAuth en Google Cloud).
  - **Pendiente**: generar el resto del libro en L4 (`3-9` o vacío, que junta todo sin volver a generar lo que está en caché).
- **2026-12-23 (nube)**: mejoras de sonido en el generador (sin probar aún con el modelo real):
  - `level()`: cada frase se nivela a −20 dBFS (±9 dB máx.) antes de unirlas, para que no haya frases más bajitas.
  - Al codificar: `highpass=70 Hz` (quita retumbe), compresor suave 2:1 y limitador; MP3 a 80 kbps.
    Ya no se normaliza por el pico más alto. La duración de los MP3 sigue igual que en el manifest.
  - Frases cortas: se acepta `dur <= 2*esperado + 1.5 s` (menos reintentos en nombres sueltos).
  - La muestra ahora se guarda como `prueba_v3.wav` / `prueba_latam.wav` (ya no se pisan).
  - Ojo: lo ya guardado en la caché FLAC sigue sirviendo (la clave no cambió); el nivelado se aplica al unir.
- **2026-12-24 (nube)**: velocidad y pronunciación (probado solo con `--simular`; falta probar en GPU real):
  - `--procesos N`: lanza N procesos hijos (`--trabajo k/N`), cada uno carga el modelo y genera su parte de las
    frases que faltan en la caché; arrancan uno tras otro (cuando el anterior imprime `LISTO`). Luego el proceso
    principal arma los MP3 desde la caché y genera él mismo lo que falte. El resultado es idéntico al secuencial.
    La celda 5 tiene `procesos = auto` (2 en T4, 3 con ≥ 20 GB de VRAM, limitado por RAM/5 GB).
    **Por verificar en Colab**: que no dé «CUDA out of memory» y cuánto acelera de verdad (se espera 1,5–1,8×).
  - `--diccionario "Celes = Séles; Rio = Río"` (o archivo con una regla por línea): reemplaza palabras completas
    antes de leer. Campo nuevo `diccionario` en la celda 4.
- **2026-12-24 (nube, 2)**: (probado solo con `--simular`)
  - `--dialogos X`: los párrafos que empiezan con raya, guion o comillas («—¿Quién?», «"…"») se generan con
    `exageracion + X` (máx. 1.0). Celda 4: slider *Diálogos más expresivos*, por defecto **0.15**. La clave de caché
    de esas frases incluye `|dX`, así que **si el libro ya tiene partes generadas con 0, al juntar todo se vuelven
    a generar sus diálogos**. Para el libro de Seirei Gensouki (partes 1-2 ya hechas sin esto) hay que decidir con el
    dueño: dejar 0 (rápido, igual que antes) o aceptar que se regeneren los diálogos de las partes 1-2.
  - Celda 2: la muestra se guarda en `Audiolibros/voces/<nombre_voz>.<ext>`. Si el campo de Drive está vacío y ya
    existe una voz con ese nombre, la usa sin pedir subir nada.
- **2026-12-24 (nube, 3)**: celda 5 con `aviso_ntfy` (opcional): al terminar o detenerse manda una notificación
  a `https://ntfy.sh/<tema>` (el dueño instala la app ntfy y se suscribe al tema). Solo se envía el mensaje de estado.
- **2026-12-24 (nube, 4)**: **voz en vivo** (celda 6, `servidor_colab.py`; probado solo con `--simular --sin-tunel`):
  - El dueño quiere que la app se conecte al Colab y lea cualquier libro con la voz clonada, sin pasar archivos.
  - La celda 6 carga N copias de Chatterbox (`copias = auto`: 2 en T4, 3 con ≥ 20 GB), abre un túnel
    **Cloudflare quick tunnel** (`cloudflared`, se descarga de GitHub; dirección `https://…trycloudflare.com`, cambia
    en cada arranque) y publica `{"audiolibro":"servidor","url","clave"}` en `https://ntfy.sh/<codigo_app>`.
    El `codigo_app` (`audiolibro-xxxxxxxxxxxx`) lo genera la app en Ajustes → Voz de Colab en vivo.
  - API: `GET /estado` y `POST /frase {"texto"}` → WAV 16 bits 24 kHz, con cabecera `X-Clave` (aleatoria por arranque).
    Usa `to_speech`, el diccionario, `synth_chunk` (reintentos), `level` y los diálogos; caché en
    `Drive/Audiolibros/vivo/*.wav` (lo ya escuchado sale al instante).
  - La app pide 6 frases por adelantado, 3 a la vez, y si falla busca de nuevo la dirección en ntfy.
  - **Por probar en Colab real**: que el túnel abra, la latencia entre frases en T4 vs L4, y que Colab no corte la
    sesión con la pestaña abierta. La celda debe quedar corriendo (⏹ para parar).
- **2026-12-24 (nube, 5)**: cambios para el cuaderno y **guía de prueba para la sesión local**.
  - Nuevo `--voz-dialogos <muestra>` (generar y servidor): los párrafos de diálogo (raya, comillas) salen con otra voz.
    Se guardan las dos «huellas» de Chatterbox (`model.conds`) y se cambia entre ellas por frase. Celda 4: campo
    `voz_dialogos` = nombre de una voz guardada en `Audiolibros/voces`. La clave de caché de esas frases lleva `|v<hash>`.
  - La app guarda en el celular lo que manda el Colab (hasta 2 GB) y puede «preparar sin internet» capítulos enteros
    (3 pedidos a la vez a `/frase`).
  - **PRUEBA PENDIENTE (sesión local, con Chrome y Colab Pro):**
    1. Abrir el cuaderno desde GitHub (rama `fase-1-app-android`), GPU **L4**. Correr pasos 1 y 2 (voz guardada).
    2. Paso 4 opcional (ajustes). Paso 6 con `codigo_app` = el que el dueño vea en la app (Ajustes → Voz de Colab en vivo;
       pedírselo) y `copias = auto`.
    3. Verificar en la salida: «Voz en vivo lista», la dirección `https://…trycloudflare.com#clave` y «La app la encuentra sola».
    4. Desde el PC, con la clave: `curl -H "X-Clave: <clave>" <url>/estado` y
       `curl -H "X-Clave: <clave>" -d '{"texto":"Hola, esta es una prueba."}' <url>/frase -o f.wav` → debe ser un WAV.
       Medir el tiempo de 5 frases seguidas (`segundos_por_frase` en `/estado`). Anotarlo aquí para T4 y L4.
    5. Pedir al dueño que en la app elija esa voz y escuche 2–3 min: ¿hay pausas entre frases? Si hay, probar `copias = 3`.
    6. Dejarlo 30–60 min corriendo con la pestaña abierta y anotar si Colab corta la sesión.
    7. Anotar aquí cualquier error (túnel que no abre, CUDA out of memory con 2–3 copias, etc.).
- **2026-12-24 (nube, 6)**: **el usuario ya no usa Colab**. Todo se hace desde la app; Colab desapareció de la interfaz.
  - Nuevo `servidor/` (ver `servidor/LEEME.md`): servidor de la casa del dueño (Linux **sin GPU**, por **Tailscale**).
    Recibe libros de la app, los graba con Chatterbox en CPU, arma el `.audiolibro.zip` y la app lo baja sola y
    convierte el libro (mismo id y progreso). La muestra de voz la sube la app. Probado aquí con `--simular`.
  - Nuevo `colab/Entrenar_voz_celular.ipynb` (+ `entrenar_voz_celular.py`): Chatterbox graba ~1.500 frases con la
    voz clonada y se ajusta Piper es_MX «ald» medium (piper1-gpl, `--model.warmstart_ckpt`, espeak `es-419`,
    600 épocas ≈ 6–8 h en L4, se reanuda solo desde Drive). Exporta `voz_celular.tar.bz2` (propia.onnx con los
    metadatos de sherpa copiados del ald original + tokens.txt) en `Drive/Audiolibros/voz_celular`.
  - **PENDIENTE PARA LA SESIÓN LOCAL (en orden):**
    1. Instalar el servidor en el server del dueño (SSH desde el PC): `bash servidor/instalar.sh <código>`.
       El código lo ve el dueño en la app: Ajustes → Mi servidor (pedírselo). Revisar que torch CPU y Chatterbox
       carguen en CPU (`journalctl -u audiolibro -f`); si `from_pretrained(device="cpu")` falla por `map_location`,
       arreglarlo en `ChatterboxVoice._load`. Anotar la velocidad (`/estado` → `velocidad`, 1 = tiempo real).
    2. Pedir al dueño que suba su nota de voz desde la app (Tu voz → Elegir nota de voz).
    3. Correr `Entrenar_voz_celular.ipynb` en Colab (L4) con esa voz (está en Drive `Audiolibros/voces`; si no,
       bajarla del servidor `~/audiolibro-datos/voz/`). Revisar los IDs de Gutenberg (`GUTENBERG` en el .py):
       los puse de memoria; si alguno falla, cambiarlo por otro libro en español de dominio público.
    4. Subir `voz_celular.tar.bz2` al servidor con el `curl` de `servidor/LEEME.md`. La app la ofrece sola.
    5. Escuchar la voz del celular: si suena metálica, entrenar más épocas (sigue desde el último punto).
