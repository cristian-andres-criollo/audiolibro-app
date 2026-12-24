package com.criollo.audiolibro;

import android.Manifest;
import android.content.ComponentName;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.database.Cursor;
import android.net.Uri;
import android.os.IBinder;
import android.provider.OpenableColumns;
import android.util.Base64;

import androidx.annotation.Nullable;
import android.speech.tts.TextToSpeech;
import android.speech.tts.Voice;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;

/** Puente entre la app web y el servicio de lectura nativo. */
@CapacitorPlugin(
        name = "Reader",
        permissions = {
                @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS })
        }
)
public class ReaderPlugin extends Plugin implements ReaderService.Listener {

    private ReaderService service;
    private final List<Consumer<ReaderService>> pending = new ArrayList<>();

    private final ServiceConnection connection = new ServiceConnection() {
        @Override
        public void onServiceConnected(ComponentName name, IBinder binder) {
            service = ((ReaderService.LocalBinder) binder).get();
            service.setListener(ReaderPlugin.this);
            List<Consumer<ReaderService>> copy = new ArrayList<>(pending);
            pending.clear();
            for (Consumer<ReaderService> c : copy) c.accept(service);
        }

        @Override
        public void onServiceDisconnected(ComponentName name) {
            service = null;
        }
    };

    @Override
    public void load() {
        Context ctx = getContext();
        android.content.SharedPreferences sp = ctx.getSharedPreferences("reader", Context.MODE_PRIVATE);
        VoiceModels.serverUrl = sp.getString("server_url", "");
        VoiceModels.serverKey = sp.getString("server_key", "");
        ctx.bindService(new Intent(ctx, ReaderService.class), connection, Context.BIND_AUTO_CREATE);
        // La app se abrió desde «Abrir con Audiolibro» estando cerrada.
        handleIncoming(getActivity().getIntent());
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        // La app ya estaba abierta (launchMode singleTask) y llega otro archivo.
        handleIncoming(intent);
    }

    // ───────────── archivos que llegan de otra app (Drive, Descargas…) ─────────────

    private File incomingDir() {
        return new File(getContext().getCacheDir(), "incoming");
    }

    /**
     * Copia el archivo recibido a la caché (el permiso sobre el content:// de Drive es temporal)
     * y avisa a la web con el evento "incomingFile". Se retiene hasta que la web escuche.
     */
    @SuppressWarnings("deprecation")
    private void handleIncoming(@Nullable Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        String mime = intent.getType();
        // Un enlace o texto compartido (por ejemplo desde Chrome).
        if (Intent.ACTION_SEND.equals(action) && mime != null && mime.startsWith("text/")
                && intent.getParcelableExtra(Intent.EXTRA_STREAM) == null) {
            String text = intent.getStringExtra(Intent.EXTRA_TEXT);
            String subject = intent.getStringExtra(Intent.EXTRA_SUBJECT);
            intent.setAction(null);
            if (text == null || text.trim().isEmpty()) return;
            JSObject d = new JSObject();
            d.put("text", text);
            if (subject != null) d.put("name", subject);
            notifyListeners("incomingFile", d, true);
            return;
        }
        // Fotos de páginas: se copian todas y se reconocen con OCR.
        if (mime != null && mime.startsWith("image/") && (Intent.ACTION_SEND.equals(action) || Intent.ACTION_SEND_MULTIPLE.equals(action))) {
            final java.util.ArrayList<Uri> uris = new java.util.ArrayList<>();
            if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
                java.util.ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
                if (list != null) uris.addAll(list);
            } else {
                Uri u = intent.getParcelableExtra(Intent.EXTRA_STREAM);
                if (u != null) uris.add(u);
            }
            intent.setAction(null);
            if (uris.isEmpty()) return;
            getBridge().execute(() -> {
                JSObject data = new JSObject();
                try {
                    ContentResolver cr = getContext().getContentResolver();
                    File dir = new File(getContext().getCacheDir(), "fotos");
                    deleteTree(dir);
                    if (!dir.mkdirs()) throw new java.io.IOException("No se pudo crear " + dir);
                    JSArray paths = new JSArray();
                    int k = 0;
                    for (Uri u : uris) {
                        File out = new File(dir, String.format(java.util.Locale.ROOT, "pagina_%04d.jpg", ++k));
                        try (InputStream in = cr.openInputStream(u); FileOutputStream o = new FileOutputStream(out)) {
                            if (in == null) continue;
                            byte[] buf = new byte[1 << 16];
                            int n;
                            while ((n = in.read(buf)) > 0) o.write(buf, 0, n);
                        }
                        paths.put(out.getAbsolutePath());
                    }
                    data.put("images", paths);
                    data.put("name", "Fotos");
                } catch (Exception e) {
                    data.put("error", e.getMessage() != null ? e.getMessage() : e.toString());
                }
                notifyListeners("incomingFile", data, true);
            });
            return;
        }
        Uri uri = null;
        if (Intent.ACTION_VIEW.equals(action)) uri = intent.getData();
        else if (Intent.ACTION_SEND.equals(action)) uri = intent.getParcelableExtra(Intent.EXTRA_STREAM);
        if (uri == null) return;
        intent.setAction(null); // que no se vuelva a importar al girar la pantalla o volver a la app
        final Uri src = uri;
        getBridge().execute(() -> {
            JSObject data = new JSObject();
            try {
                ContentResolver cr = getContext().getContentResolver();
                String name = displayName(cr, src);
                File dir = incomingDir();
                deleteTree(dir);
                if (!dir.mkdirs()) throw new java.io.IOException("No se pudo crear " + dir);
                File out = new File(dir, name.replaceAll("[/\\\\]", "_"));
                try (InputStream in = cr.openInputStream(src); FileOutputStream o = new FileOutputStream(out)) {
                    if (in == null) throw new java.io.IOException("No se pudo leer el archivo");
                    byte[] buf = new byte[1 << 16];
                    int n;
                    while ((n = in.read(buf)) > 0) o.write(buf, 0, n);
                }
                data.put("path", out.getAbsolutePath());
                data.put("name", name);
                data.put("type", cr.getType(src));
            } catch (Exception e) {
                data.put("error", e.getMessage() != null ? e.getMessage() : e.toString());
            }
            notifyListeners("incomingFile", data, true);
        });
    }

    private static String displayName(ContentResolver cr, Uri uri) {
        try (Cursor c = cr.query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                String n = c.getString(0);
                if (n != null && !n.isEmpty()) return n;
            }
        } catch (Exception ignored) { }
        String last = uri.getLastPathSegment();
        return last != null && !last.isEmpty() ? last : "archivo.zip";
    }

    /** Borra la copia temporal cuando la web ya lo importó. */
    @PluginMethod
    public void releaseIncoming(PluginCall call) {
        getBridge().execute(() -> {
            deleteTree(incomingDir());
            call.resolve();
        });
    }

    @Override
    protected void handleOnDestroy() {
        if (service != null) service.setListener(null);
        try { getContext().unbindService(connection); } catch (Exception ignored) { }
        service = null;
        super.handleOnDestroy();
    }

    /** Ejecuta en el hilo principal cuando el servicio ya está conectado. */
    private void withService(PluginCall call, Consumer<ReaderService> action) {
        getBridge().executeOnMainThread(() -> {
            Consumer<ReaderService> run = s -> {
                try {
                    action.accept(s);
                } catch (Exception e) {
                    call.reject(e.getMessage() != null ? e.getMessage() : e.toString());
                }
            };
            if (service != null) run.accept(service);
            else pending.add(run);
        });
    }

    // ───────────── eventos hacia JS ─────────────

    @Override
    public void onProgress(String bookId, int index) {
        JSObject d = new JSObject();
        d.put("bookId", bookId);
        d.put("index", index);
        notifyListeners("progress", d);
    }

    @Override
    public void onState(boolean playing, String reason, String message) {
        JSObject d = new JSObject();
        d.put("playing", playing);
        d.put("reason", reason);
        if (message != null) d.put("message", message);
        notifyListeners("state", d);
    }

    @Override
    public void onBuffering(boolean buffering) {
        JSObject d = new JSObject();
        d.put("buffering", buffering);
        notifyListeners("buffering", d);
    }

    // ───────────── voces neuronales ─────────────

    private final AtomicBoolean downloadCancelled = new AtomicBoolean(false);
    private volatile boolean downloading = false;
    private volatile String downloadingModel = null;

    @PluginMethod
    public void getNeuralStatus(PluginCall call) {
        String model = call.getString("model", VoiceModels.SUPERTONIC);
        if (VoiceModels.url(model) == null) model = VoiceModels.SUPERTONIC;
        JSObject r = new JSObject();
        r.put("model", model);
        r.put("installed", VoiceModels.isInstalled(getContext(), model));
        r.put("downloading", downloading && model.equals(downloadingModel));
        r.put("sizeBytes", VoiceModels.bytes(model));
        call.resolve(r);
    }

    @PluginMethod
    public void downloadVoice(PluginCall call) {
        if (downloading) {
            call.reject("Ya hay una descarga en curso");
            return;
        }
        downloading = true;
        downloadCancelled.set(false);
        final String model = call.getString("model", VoiceModels.SUPERTONIC);
        downloadingModel = model;
        new Thread(() -> {
            try {
                VoiceModels.download(getContext(), model, (done, total) -> {
                    JSObject d = new JSObject();
                    d.put("model", model);
                    d.put("done", done);
                    d.put("total", total);
                    notifyListeners("download", d);
                }, downloadCancelled);
                call.resolve();
            } catch (Exception e) {
                call.reject(downloadCancelled.get() ? "Descarga cancelada" : ("No se pudo descargar la voz: " + e.getMessage()));
            } finally {
                downloading = false;
            }
        }, "descarga-voz").start();
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        downloadCancelled.set(true);
        call.resolve();
    }

    @PluginMethod
    public void deleteVoice(PluginCall call) {
        final String model = call.getString("model", VoiceModels.SUPERTONIC);
        withService(call, s -> {
            s.pause();
            VoiceModels.delete(getContext(), model);
            call.resolve();
        });
    }

    @PluginMethod
    public void preview(PluginCall call) {
        String voice = call.getString("voice");
        String text = call.getString("text", "Hola, así sueno leyendo tus documentos.");
        withService(call, s -> { s.preview(voice, text); call.resolve(); });
    }

    @PluginMethod
    public void setNeuralQuality(PluginCall call) {
        int steps = call.getInt("steps", 6);
        withService(call, s -> { s.setNeuralSteps(steps); call.resolve(); });
    }

    // ───────────── métodos ─────────────

    @PluginMethod
    public void getVoices(PluginCall call) {
        withService(call, s -> waitForVoices(call, s, 0));
    }

    private void waitForVoices(PluginCall call, ReaderService s, int attempt) {
        if (!s.isTtsReady() && attempt < 20) {
            getBridge().executeOnMainThread(() -> getBridge().getWebView().postDelayed(() -> waitForVoices(call, s, attempt + 1), 150));
            return;
        }
        JSArray arr = new JSArray();
        Set<Voice> voices = s.getVoices();
        if (voices != null) {
            for (Voice v : voices) {
                JSObject o = new JSObject();
                o.put("name", v.getName());
                o.put("lang", v.getLocale().toLanguageTag());
                o.put("quality", v.getQuality());
                o.put("network", v.isNetworkConnectionRequired());
                Set<String> features = v.getFeatures();
                boolean notInstalled = features != null && features.contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED);
                o.put("installed", !notInstalled);
                arr.put(o);
            }
        }
        JSObject ret = new JSObject();
        ret.put("voices", arr);
        call.resolve(ret);
    }

    @PluginMethod
    public void load(PluginCall call) {
        String bookId = call.getString("bookId");
        JSArray arr = call.getArray("chunks");
        if (bookId == null || arr == null) {
            call.reject("Faltan bookId o chunks");
            return;
        }
        String[] chunks = new String[arr.length()];
        for (int i = 0; i < chunks.length; i++) chunks[i] = arr.optString(i, "");
        String title = call.getString("title", "");
        int index = call.getInt("index", 0);
        float rate = call.getFloat("rate", 1f);
        String voice = call.getString("voice");
        // Audiolibro grabado: nombres relativos a files/audiobooks y el segundo de inicio de cada frase.
        String[] audioFiles = null;
        int[] chunkFile = null;
        double[] chunkStart = null;
        JSArray af = call.getArray("audioFiles");
        JSArray cf = call.getArray("chunkFile");
        JSArray cs = call.getArray("chunkStart");
        if (af != null && cf != null && cs != null && af.length() > 0) {
            File base = audioRoot();
            audioFiles = new String[af.length()];
            for (int i = 0; i < audioFiles.length; i++) audioFiles[i] = new File(base, af.optString(i, "")).getAbsolutePath();
            chunkFile = new int[cf.length()];
            for (int i = 0; i < chunkFile.length; i++) chunkFile[i] = cf.optInt(i, 0);
            chunkStart = new double[cs.length()];
            for (int i = 0; i < chunkStart.length; i++) chunkStart[i] = cs.optDouble(i, 0);
        }
        final String[] fAudio = audioFiles;
        final int[] fChunkFile = chunkFile;
        final double[] fChunkStart = chunkStart;
        withService(call, s -> {
            s.load(bookId, title, chunks, index, rate, voice, fAudio, fChunkFile, fChunkStart);
            call.resolve();
        });
    }

    // ───────────── audiolibros grabados ─────────────

    private File audioRoot() {
        return new File(getContext().getFilesDir(), "audiobooks");
    }

    /** Ruta segura dentro de files/audiobooks (sin "..", sin rutas absolutas). */
    @Nullable
    private File audioFile(@Nullable String rel) {
        if (rel == null || rel.isEmpty() || rel.startsWith("/") || rel.contains("..")) return null;
        return new File(audioRoot(), rel);
    }

    /** Escribe un pedazo (base64) de un archivo de audio; append=false lo empieza de cero. */
    @PluginMethod
    public void writeAudio(PluginCall call) {
        File f = audioFile(call.getString("path"));
        String data = call.getString("data");
        boolean append = Boolean.TRUE.equals(call.getBoolean("append", false));
        if (f == null || data == null) {
            call.reject("Ruta o datos inválidos");
            return;
        }
        getBridge().execute(() -> {
            try {
                File dir = f.getParentFile();
                if (dir != null && !dir.exists() && !dir.mkdirs()) throw new java.io.IOException("No se pudo crear " + dir);
                byte[] bytes = Base64.decode(data, Base64.DEFAULT);
                try (FileOutputStream out = new FileOutputStream(f, append)) {
                    out.write(bytes);
                }
                call.resolve();
            } catch (Exception e) {
                call.reject("No se pudo guardar el audio: " + e.getMessage());
            }
        });
    }

    /**
     * Copia un pedazo de un archivo recibido («Abrir con») directo a la carpeta de audio, sin pasar por base64.
     * Sirve para sacar los MP3 del .zip (vienen sin compresión) en segundos.
     */
    @PluginMethod
    public void copyIncomingAudio(PluginCall call) {
        File f = audioFile(call.getString("path"));
        String src = call.getString("src");
        Long start = call.getLong("start");
        Long length = call.getLong("length");
        if (f == null || src == null || start == null || length == null || start < 0 || length < 0) {
            call.reject("Datos inválidos");
            return;
        }
        getBridge().execute(() -> {
            try {
                File in = new File(src).getCanonicalFile();
                String root = incomingDir().getCanonicalPath() + File.separator;
                if (!in.getPath().startsWith(root)) throw new java.io.IOException("Origen no permitido");
                File dir = f.getParentFile();
                if (dir != null && !dir.exists() && !dir.mkdirs()) throw new java.io.IOException("No se pudo crear " + dir);
                try (java.io.FileInputStream is = new java.io.FileInputStream(in);
                     FileOutputStream os = new FileOutputStream(f, false)) {
                    java.nio.channels.FileChannel ic = is.getChannel();
                    java.nio.channels.FileChannel oc = os.getChannel();
                    long pos = start, left = length;
                    while (left > 0) {
                        long n = ic.transferTo(pos, left, oc);
                        if (n <= 0) throw new java.io.IOException("El archivo terminó antes de tiempo");
                        pos += n;
                        left -= n;
                    }
                }
                call.resolve();
            } catch (Exception e) {
                call.reject("No se pudo guardar el audio: " + e.getMessage());
            }
        });
    }

    private com.google.mlkit.vision.text.TextRecognizer recognizer;

    /**
     * Reconoce el texto de una imagen (página escaneada) con ML Kit, sin internet.
     * Devuelve las líneas en orden de lectura, bloque por bloque, con su posición en píxeles.
     */
    @PluginMethod
    public void ocr(PluginCall call) {
        String data = call.getString("image");
        if (data == null) {
            call.reject("Sin imagen");
            return;
        }
        new Thread(() -> {
            try {
                byte[] bytes = Base64.decode(data, Base64.DEFAULT);
                android.graphics.Bitmap bmp = android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                if (bmp == null) throw new java.io.IOException("Imagen no válida");
                synchronized (this) {
                    if (recognizer == null) {
                        recognizer = com.google.mlkit.vision.text.TextRecognition.getClient(
                                com.google.mlkit.vision.text.latin.TextRecognizerOptions.DEFAULT_OPTIONS);
                    }
                }
                com.google.mlkit.vision.common.InputImage img = com.google.mlkit.vision.common.InputImage.fromBitmap(bmp, 0);
                com.google.mlkit.vision.text.Text result = com.google.android.gms.tasks.Tasks.await(recognizer.process(img));
                com.getcapacitor.JSArray lines = new com.getcapacitor.JSArray();
                for (com.google.mlkit.vision.text.Text.TextBlock block : result.getTextBlocks()) {
                    for (com.google.mlkit.vision.text.Text.Line line : block.getLines()) {
                        android.graphics.Rect r = line.getBoundingBox();
                        JSObject o = new JSObject();
                        o.put("text", line.getText());
                        o.put("top", r == null ? 0 : r.top);
                        o.put("height", r == null ? 0 : r.height());
                        lines.put(o);
                    }
                }
                bmp.recycle();
                JSObject r = new JSObject();
                r.put("lines", lines);
                r.put("width", img.getWidth());
                call.resolve(r);
            } catch (Exception e) {
                call.reject("No se pudo reconocer el texto: " + e.getMessage());
            }
        }, "ocr").start();
    }

    /** Abre el menú «Compartir» de Android con un archivo (para guardar la copia de seguridad en Drive, etc.). */
    @PluginMethod
    public void shareFile(PluginCall call) {
        String name = call.getString("name", "archivo");
        String data = call.getString("data");
        String mime = call.getString("mime", "application/octet-stream");
        if (data == null) {
            call.reject("Sin datos");
            return;
        }
        getBridge().execute(() -> {
            try {
                File dir = new File(getContext().getCacheDir(), "compartir");
                deleteTree(dir);
                if (!dir.mkdirs()) throw new java.io.IOException("No se pudo crear " + dir);
                File out = new File(dir, name.replaceAll("[/\\\\]", "_"));
                try (FileOutputStream o = new FileOutputStream(out)) {
                    o.write(Base64.decode(data, Base64.DEFAULT));
                }
                Uri uri = androidx.core.content.FileProvider.getUriForFile(getContext(),
                        getContext().getPackageName() + ".fileprovider", out);
                Intent send = new Intent(Intent.ACTION_SEND).setType(mime)
                        .putExtra(Intent.EXTRA_STREAM, uri)
                        .putExtra(Intent.EXTRA_TITLE, name)
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                Intent chooser = Intent.createChooser(send, "Guardar la copia en…")
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                getContext().startActivity(chooser);
                call.resolve();
            } catch (Exception e) {
                call.reject("No se pudo compartir: " + e.getMessage());
            }
        });
    }

    /** Borra la carpeta de audio de un libro. */
    @PluginMethod
    public void deleteAudio(PluginCall call) {
        File dir = audioFile(call.getString("bookId"));
        if (dir == null) {
            call.reject("Libro inválido");
            return;
        }
        getBridge().execute(() -> {
            deleteTree(dir);
            call.resolve();
        });
    }

    private static void deleteTree(File f) {
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) deleteTree(k);
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }

    @PluginMethod
    public void play(PluginCall call) {
        withService(call, s -> { s.play(); call.resolve(); });
    }

    @PluginMethod
    public void pause(PluginCall call) {
        withService(call, s -> { s.pause(); call.resolve(); });
    }

    @PluginMethod
    public void seek(PluginCall call) {
        int index = call.getInt("index", 0);
        withService(call, s -> { s.seek(index); call.resolve(); });
    }

    @PluginMethod
    public void setRate(PluginCall call) {
        float rate = call.getFloat("rate", 1f);
        withService(call, s -> { s.setRate(rate); call.resolve(); });
    }

    @PluginMethod
    public void setVoice(PluginCall call) {
        String voice = call.getString("voice");
        withService(call, s -> { s.setVoice(voice); call.resolve(); });
    }

    @PluginMethod
    public void setSleepTimer(PluginCall call) {
        Double minutes = call.getDouble("minutes", 0.0);
        boolean smooth = Boolean.TRUE.equals(call.getBoolean("smooth", true));
        withService(call, s -> { s.setSleepTimer(minutes != null ? minutes : 0, smooth); call.resolve(); });
    }

    /** Sonido de fondo debajo de la voz. */
    @PluginMethod
    public void setAmbient(PluginCall call) {
        String kind = call.getString("kind", "");
        float volume = call.getFloat("volume", 0.25f);
        withService(call, s -> { s.setAmbient(kind, volume); call.resolve(); });
    }

    @PluginMethod
    public void setStopAt(PluginCall call) {
        int index = call.getInt("index", -1);
        withService(call, s -> { s.setStopAt(index); call.resolve(); });
    }

    @PluginMethod
    public void getState(PluginCall call) {
        withService(call, s -> {
            JSObject r = new JSObject();
            r.put("bookId", s.getBookId());
            r.put("index", s.getIndex());
            r.put("playing", s.isPlaying());
            call.resolve(r);
        });
    }

    // ─────────── servidor de la casa ───────────

    @PluginMethod
    public void setServer(PluginCall call) {
        String url = call.getString("url", "");
        String key = call.getString("key", "");
        VoiceModels.serverUrl = url == null ? "" : url.replaceAll("/+$", "");
        VoiceModels.serverKey = key == null ? "" : key;
        getContext().getSharedPreferences("reader", Context.MODE_PRIVATE).edit()
                .putString("server_url", VoiceModels.serverUrl).putString("server_key", VoiceModels.serverKey).apply();
        call.resolve();
    }

    /**
     * Pedido HTTP desde el lado nativo: el navegador de la app no deja hablar con http:// (el servidor
     * de la casa por Tailscale). Cuerpo como texto o base64; respuesta como texto o base64.
     */
    @PluginMethod
    public void http(PluginCall call) {
        final String url = call.getString("url", "");
        final String method = call.getString("method", "GET");
        final JSObject headers = call.getObject("headers", new JSObject());
        final String body = call.getString("body");
        final String bodyBase64 = call.getString("bodyBase64");
        final boolean asBase64 = Boolean.TRUE.equals(call.getBoolean("responseBase64", false));
        final int timeout = call.getInt("timeout", 30000);
        new Thread(() -> {
            java.net.HttpURLConnection c = null;
            try {
                c = (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
                c.setRequestMethod(method);
                c.setConnectTimeout(Math.min(timeout, 15000));
                c.setReadTimeout(timeout);
                java.util.Iterator<String> it = headers.keys();
                while (it.hasNext()) {
                    String k = it.next();
                    c.setRequestProperty(k, headers.getString(k));
                }
                byte[] out = bodyBase64 != null ? Base64.decode(bodyBase64, Base64.DEFAULT)
                        : body != null ? body.getBytes(java.nio.charset.StandardCharsets.UTF_8) : null;
                if (out != null) {
                    c.setDoOutput(true);
                    c.setFixedLengthStreamingMode(out.length);
                    try (java.io.OutputStream os = c.getOutputStream()) { os.write(out); }
                }
                int code = c.getResponseCode();
                InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
                java.io.ByteArrayOutputStream buf = new java.io.ByteArrayOutputStream();
                if (in != null) {
                    byte[] b = new byte[1 << 15];
                    int n;
                    while ((n = in.read(b)) > 0) buf.write(b, 0, n);
                    in.close();
                }
                JSObject r = new JSObject();
                r.put("status", code);
                r.put("data", asBase64 && code < 400 ? Base64.encodeToString(buf.toByteArray(), Base64.NO_WRAP)
                        : new String(buf.toByteArray(), java.nio.charset.StandardCharsets.UTF_8));
                call.resolve(r);
            } catch (Exception e) {
                call.reject("No hay conexión con el servidor (" + e.getClass().getSimpleName() + ")");
            } finally {
                if (c != null) c.disconnect();
            }
        }, "http").start();
    }

    private final AtomicBoolean fileDownloadCancelled = new AtomicBoolean(false);

    /** Descarga un archivo grande a la caché (p. ej. el audiolibro grabado), con avance y reanudación. */
    @PluginMethod
    public void downloadFile(PluginCall call) {
        final String url = call.getString("url", "");
        final JSObject headers = call.getObject("headers", new JSObject());
        final String name = call.getString("name", "descarga.zip").replaceAll("[^A-Za-z0-9._-]", "_");
        fileDownloadCancelled.set(false);
        new Thread(() -> {
            File dir = new File(getContext().getCacheDir(), "descargas");
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
            File part = new File(dir, name + ".part");
            File done = new File(dir, name);
            java.net.HttpURLConnection c = null;
            try {
                long have = part.isFile() ? part.length() : 0;
                c = (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
                c.setConnectTimeout(15000);
                c.setReadTimeout(60000);
                java.util.Iterator<String> it = headers.keys();
                while (it.hasNext()) {
                    String k = it.next();
                    c.setRequestProperty(k, headers.getString(k));
                }
                if (have > 0) c.setRequestProperty("Range", "bytes=" + have + "-");
                int code = c.getResponseCode();
                if (code == 200) have = 0;
                else if (code != 206) throw new java.io.IOException("el servidor respondió " + code);
                long total = have + Math.max(0, c.getContentLengthLong());
                try (InputStream in = c.getInputStream(); FileOutputStream out = new FileOutputStream(part, have > 0)) {
                    byte[] b = new byte[1 << 16];
                    int n;
                    long got = have, last = 0;
                    while ((n = in.read(b)) > 0) {
                        if (fileDownloadCancelled.get()) throw new java.io.IOException("cancelado");
                        out.write(b, 0, n);
                        got += n;
                        if (got - last > 1 << 20) {
                            last = got;
                            JSObject d = new JSObject();
                            d.put("name", name);
                            d.put("done", got);
                            d.put("total", total);
                            notifyListeners("fileDownload", d);
                        }
                    }
                }
                //noinspection ResultOfMethodCallIgnored
                done.delete();
                if (!part.renameTo(done)) throw new java.io.IOException("no se pudo guardar");
                JSObject r = new JSObject();
                r.put("path", done.getAbsolutePath());
                r.put("size", done.length());
                call.resolve(r);
            } catch (Exception e) {
                call.reject("No se pudo descargar: " + e.getMessage());
            } finally {
                if (c != null) c.disconnect();
            }
        }, "descarga").start();
    }

    @PluginMethod
    public void deleteDownload(PluginCall call) {
        String path = call.getString("path", "");
        File f = new File(path);
        File dir = new File(getContext().getCacheDir(), "descargas");
        if (f.getAbsolutePath().startsWith(dir.getAbsolutePath())) {
            //noinspection ResultOfMethodCallIgnored
            f.delete();
        }
        call.resolve();
    }

    /** Descarga una página web (sin las restricciones del navegador) para leer el artículo. */
    @PluginMethod
    public void fetchUrl(PluginCall call) {
        String url = call.getString("url", "");
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            call.reject("Enlace no válido");
            return;
        }
        new Thread(() -> {
            java.net.HttpURLConnection c = null;
            try {
                c = (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
                c.setInstanceFollowRedirects(true);
                c.setConnectTimeout(15000);
                c.setReadTimeout(30000);
                c.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Mobile Safari/537.36");
                c.setRequestProperty("Accept-Language", "es-419,es;q=0.9,en;q=0.5");
                int code = c.getResponseCode();
                if (code >= 400) throw new java.io.IOException("la página respondió " + code);
                java.io.ByteArrayOutputStream buf = new java.io.ByteArrayOutputStream();
                try (InputStream in = c.getInputStream()) {
                    byte[] b = new byte[65536];
                    int n;
                    while ((n = in.read(b)) > 0 && buf.size() < 8 * 1024 * 1024) buf.write(b, 0, n);
                }
                byte[] bytes = buf.toByteArray();
                String ctype = c.getContentType() == null ? "" : c.getContentType();
                String charset = null;
                java.util.regex.Matcher m = java.util.regex.Pattern.compile("charset=([\\w-]+)", java.util.regex.Pattern.CASE_INSENSITIVE).matcher(ctype);
                if (m.find()) charset = m.group(1);
                if (charset == null) {
                    String head = new String(bytes, 0, Math.min(bytes.length, 4096), java.nio.charset.StandardCharsets.ISO_8859_1);
                    java.util.regex.Matcher mm = java.util.regex.Pattern.compile("<meta[^>]+charset=[\"']?([\\w-]+)", java.util.regex.Pattern.CASE_INSENSITIVE).matcher(head);
                    if (mm.find()) charset = mm.group(1);
                }
                java.nio.charset.Charset cs;
                try { cs = java.nio.charset.Charset.forName(charset == null ? "UTF-8" : charset); } catch (Exception e) { cs = java.nio.charset.StandardCharsets.UTF_8; }
                JSObject r = new JSObject();
                r.put("html", new String(bytes, cs));
                r.put("url", c.getURL().toString());
                r.put("type", ctype);
                call.resolve(r);
            } catch (Exception e) {
                call.reject("No pude abrir la página: " + e.getMessage());
            } finally {
                if (c != null) c.disconnect();
            }
        }, "pagina").start();
    }

    /** Dirección y clave del Colab con la voz clonada en vivo. */
    @PluginMethod
    public void setColab(PluginCall call) {
        String url = call.getString("url", "");
        String key = call.getString("key", "");
        String voz = call.getString("voz", "");
        withService(call, s -> { s.setColab(url, key, voz); call.resolve(); });
    }

    private final AtomicBoolean prefetchCancelled = new AtomicBoolean(false);
    private volatile boolean prefetching = false;

    /**
     * Pide al Colab las frases [from, to) del libro abierto y las guarda en el celular,
     * para escucharlas después sin internet. Avisa el avance con el evento "colabPrefetch".
     */
    @PluginMethod
    public void prefetchColab(PluginCall call) {
        if (prefetching) {
            call.reject("Ya se está preparando otra parte");
            return;
        }
        final int from = call.getInt("from", 0);
        final int toReq = call.getInt("to", -1);
        withService(call, s -> {
            final String[] chunks = s.getChunks();
            final int to = toReq < 0 ? chunks.length : Math.min(toReq, chunks.length);
            android.content.SharedPreferences p = getContext().getSharedPreferences("reader", Context.MODE_PRIVATE);
            final String url = p.getString("colab_url", "");
            final String key = p.getString("colab_key", "");
            final java.util.List<Integer> todo = new java.util.ArrayList<>();
            for (int i = Math.max(0, from); i < to; i++) if (!RemoteSpeaker.isCached(getContext(), chunks[i])) todo.add(i);
            prefetching = true;
            prefetchCancelled.set(false);
            final int total = to - Math.max(0, from);
            final java.util.concurrent.atomic.AtomicInteger done = new java.util.concurrent.atomic.AtomicInteger(total - todo.size());
            final java.util.concurrent.atomic.AtomicInteger failed = new java.util.concurrent.atomic.AtomicInteger(0);
            final java.util.concurrent.atomic.AtomicInteger next = new java.util.concurrent.atomic.AtomicInteger(0);
            JSObject r = new JSObject();
            r.put("total", total);
            r.put("pending", todo.size());
            call.resolve(r);
            final int workers = 3;
            final java.util.concurrent.CountDownLatch latch = new java.util.concurrent.CountDownLatch(workers);
            for (int w = 0; w < workers; w++) {
                new Thread(() -> {
                    try {
                        int k;
                        while (!prefetchCancelled.get() && failed.get() < 5 && (k = next.getAndIncrement()) < todo.size()) {
                            try {
                                RemoteSpeaker.obtain(getContext(), url, key, chunks[todo.get(k)]);
                                done.incrementAndGet();
                            } catch (Exception e) {
                                failed.incrementAndGet();
                            }
                            JSObject d = new JSObject();
                            d.put("done", done.get());
                            d.put("total", total);
                            notifyListeners("colabPrefetch", d);
                        }
                    } finally {
                        latch.countDown();
                    }
                }, "colab-preparar").start();
            }
            new Thread(() -> {
                try { latch.await(); } catch (InterruptedException ignored) { }
                RemoteSpeaker.trimCache(getContext());
                prefetching = false;
                JSObject d = new JSObject();
                d.put("done", done.get());
                d.put("total", total);
                d.put("finished", true);
                d.put("cancelled", prefetchCancelled.get());
                d.put("failed", failed.get());
                notifyListeners("colabPrefetch", d);
            }, "colab-preparar-fin").start();
        });
    }

    @PluginMethod
    public void cancelColabPrefetch(PluginCall call) {
        prefetchCancelled.set(true);
        call.resolve();
    }

    /** Cuánto ocupa lo guardado de la voz de Colab, y cuántas frases del libro abierto ya están. */
    @PluginMethod
    public void colabCacheInfo(PluginCall call) {
        final int from = call.getInt("from", 0);
        final int to = call.getInt("to", -1);
        withService(call, s -> new Thread(() -> {
            String[] chunks = s.getChunks();
            int end = to < 0 ? chunks.length : Math.min(to, chunks.length);
            int have = 0;
            for (int i = Math.max(0, from); i < end; i++) if (RemoteSpeaker.isCached(getContext(), chunks[i])) have++;
            JSObject r = new JSObject();
            r.put("bytes", RemoteSpeaker.cacheBytes(getContext()));
            r.put("have", have);
            r.put("total", Math.max(0, end - Math.max(0, from)));
            call.resolve(r);
        }).start());
    }

    @PluginMethod
    public void clearColabCache(PluginCall call) {
        new Thread(() -> { RemoteSpeaker.clearCache(getContext()); call.resolve(); }).start();
    }

    /** Posición que guardó el servicio (también al escuchar desde el widget o Android Auto). -1 si no hay. */
    @PluginMethod
    public void savedPosition(PluginCall call) {
        String id = call.getString("bookId", "");
        JSObject r = new JSObject();
        r.put("index", ReaderService.savedPosition(getContext(), id));
        call.resolve(r);
    }

    /** La app cambió la posición por su cuenta («Empezar desde el principio») o borró el libro. */
    @PluginMethod
    public void forgetPosition(PluginCall call) {
        String id = call.getString("bookId", "");
        int index = call.getInt("index", -1);
        if (index >= 0) ReaderService.setSavedPosition(getContext(), id, index);
        else {
            getContext().getSharedPreferences("reader", Context.MODE_PRIVATE).edit().remove("pos_" + id).apply();
            RecentBooks.delete(getContext(), id);
        }
        call.resolve();
    }

    @PluginMethod
    public void setNowPlaying(PluginCall call) {
        String art = call.getString("art", "");
        JSArray st = call.getArray("sectionStarts");
        JSArray tt = call.getArray("sectionTitles");
        int n = st != null && tt != null ? Math.min(st.length(), tt.length()) : 0;
        int[] starts = new int[n];
        String[] titles = new String[n];
        for (int i = 0; i < n; i++) {
            starts[i] = st.optInt(i, 0);
            titles[i] = tt.optString(i, "");
        }
        android.graphics.Bitmap bmp = null;
        if (art != null && !art.isEmpty()) {
            try {
                byte[] png = Base64.decode(art, Base64.DEFAULT);
                bmp = android.graphics.BitmapFactory.decodeByteArray(png, 0, png.length);
            } catch (Exception ignored) { }
        }
        final android.graphics.Bitmap fBmp = bmp;
        withService(call, s -> {
            s.setNowPlaying(fBmp, starts, titles);
            call.resolve();
        });
    }

    @PluginMethod
    public void openTtsSettings(PluginCall call) {
        try {
            Intent i = new Intent("com.android.settings.TTS_SETTINGS").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
        } catch (Exception e) {
            Intent i = new Intent(TextToSpeech.Engine.ACTION_INSTALL_TTS_DATA).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try { getContext().startActivity(i); } catch (Exception ignored) { }
        }
        call.resolve();
    }
}
