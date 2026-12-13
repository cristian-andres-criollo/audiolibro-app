# Audiolibro

App personal para escuchar documentos (PDF, EPUB, TXT) en voz alta, con la
pantalla apagada y con controles en los audífonos y en la pantalla de bloqueo.

## Instalar en el celular (Android)

1. En el celular, entra a GitHub → este repositorio → **Releases**.
2. Abre la versión `apk-…` más reciente y descarga **Audiolibro.apk**.
3. Ábrelo y acepta "instalar apps de origen desconocido" la primera vez.

Cada vez que se sube un cambio, GitHub Actions compila un APK nuevo. Se
instala encima del anterior sin borrar la biblioteca (siempre se firma con la
misma llave de pruebas, `android/app/audiolibro-debug.keystore`).

## Cómo está hecha

| Parte | Tecnología |
| --- | --- |
| Interfaz | Vite + TypeScript, sin framework (`src/`) |
| App Android | Capacitor 8 (`android/`) |
| Lectura de PDF | PDF.js: quita encabezados y pies que se repiten, números de página y guiones de corte; usa el índice del PDF como capítulos |
| Lectura de EPUB | JSZip + DOMParser, con el índice (nav/NCX) del libro |
| Biblioteca y progreso | IndexedDB en el celular |
| Voz natural (sin internet) | Supertonic 3 vía sherpa-onnx 2.0.4: 10 voces en español generadas en el celular (`NeuralSpeaker`, `VoiceModels`). El modelo (~123 MB) se descarga desde la app |
| Voz en Android | Plugin nativo propio (`ReaderPlugin` + `ReaderService`): servicio en primer plano con el motor de voz de Android, MediaSession, notificación, pausa al desconectar audífonos o al entrar una llamada |
| Voz en el navegador | Web Speech API (solo para probar en el PC) |

## Desarrollo

```bash
npm install
npm run dev          # probar en el navegador
npm run android:sync # compilar la web y copiarla al proyecto Android
```

`legacy-betta.html` es la primera versión (una sola página), guardada como referencia.

## Hoja de ruta

- [x] **Fase 1:** app Android instalable, biblioteca, progreso, lectura en segundo plano, EPUB/TXT, capítulos, búsqueda, temporizador.
- [x] **Fase 2:** voces neuronales dentro del celular (Supertonic 3 con sherpa-onnx), sin internet, y rediseño de la interfaz.
- [x] **Fase 3:** voz clonada con acento latino (Chatterbox es-mx-latam) generando el audiolibro en Google Colab con GPU gratis; la app importa el `.audiolibro.zip` y lo reproduce con resaltado de frases.
  Cuaderno: [`colab/Audiolibro_voz_clonada.ipynb`](https://colab.research.google.com/github/cristian-andres-criollo/audiolibro-app/blob/fase-1-app-android/colab/Audiolibro_voz_clonada.ipynb).
  Si cambias `colab/audiolibro_colab.py`, regenera el cuaderno con `python3 colab/make_notebook.py`.
- [ ] **Fase 4:** OCR para PDF escaneados, sincronizar entre PC y celular.
