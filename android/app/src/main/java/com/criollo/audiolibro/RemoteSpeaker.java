package com.criollo.audiolibro;

import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.media.PlaybackParams;
import android.util.Log;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;

/**
 * Lee con la voz clonada que genera el Colab (servidor_colab.py): le pide cada frase por internet,
 * varias por adelantado, y las reproduce en orden.
 */
final class RemoteSpeaker {
    private static final String TAG = "RemoteSpeaker";
    /** Frases pedidas por adelantado. */
    private static final int AHEAD = 6;
    /** Pedidos a la vez (el Colab atiende con varias copias del modelo). */
    private static final int WORKERS = 3;

    private final NeuralSpeaker.Callbacks cb;
    private final android.content.Context ctx;
    private final Object lock = new Object();
    /** Lo ya generado queda en el celular: así se puede escuchar sin internet. */
    static final long CACHE_LIMIT = 2L * 1024 * 1024 * 1024;

    private String[] chunks = new String[0];
    private String tag = "";
    private String url = "";
    private String key = "";
    private float speed = 1f;
    private int playIndex = 0;
    private int nextFetch = 0;
    private int session = 0;
    private boolean running = false;
    private boolean alive = true;
    private final Map<Integer, short[]> ready = new HashMap<>();
    private final Set<Integer> fetching = new HashSet<>();
    private int sampleRate = 24000;
    private int failures = 0;

    private AudioTrack track;
    private volatile float volume = 1f;

    void setVolume(float v) {
        volume = v;
        synchronized (this) {
            if (track != null) track.setVolume(v);
        }
    }
    private int trackRate = 0;
    private Thread playThread;
    private final Thread[] workers = new Thread[WORKERS];
    private volatile boolean buffering = false;

    RemoteSpeaker(android.content.Context ctx, NeuralSpeaker.Callbacks cb) {
        this.ctx = ctx.getApplicationContext();
        this.cb = cb;
    }

    // ───────────── caché en el celular ─────────────

    static java.io.File cacheDir(android.content.Context ctx) {
        java.io.File d = new java.io.File(ctx.getFilesDir(), "colab_cache");
        if (!d.isDirectory() && !d.mkdirs()) Log.w(TAG, "No se pudo crear " + d);
        return d;
    }

    /** La voz (nombre que da el Colab) y el texto identifican cada frase. */
    static java.io.File cacheFile(android.content.Context ctx, String text) {
        String voice = ctx.getSharedPreferences("reader", android.content.Context.MODE_PRIVATE).getString("colab_voz", "");
        try {
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-1");
            byte[] h = md.digest((voice + "|" + (text == null ? "" : text.trim())).getBytes(StandardCharsets.UTF_8));
            StringBuilder b = new StringBuilder();
            for (byte x : h) b.append(String.format("%02x", x));
            return new java.io.File(cacheDir(ctx), b + ".wav");
        } catch (java.security.NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    static boolean isCached(android.content.Context ctx, String text) {
        return cacheFile(ctx, text).isFile();
    }

    static long cacheBytes(android.content.Context ctx) {
        long n = 0;
        java.io.File[] fs = cacheDir(ctx).listFiles();
        if (fs != null) for (java.io.File f : fs) n += f.length();
        return n;
    }

    static void clearCache(android.content.Context ctx) {
        java.io.File[] fs = cacheDir(ctx).listFiles();
        if (fs != null) for (java.io.File f : fs) if (!f.delete()) Log.w(TAG, "No se pudo borrar " + f);
    }

    /** Si pasa del límite, borra lo más viejo. */
    static void trimCache(android.content.Context ctx) {
        java.io.File[] fs = cacheDir(ctx).listFiles();
        if (fs == null) return;
        long total = 0;
        for (java.io.File f : fs) total += f.length();
        if (total <= CACHE_LIMIT) return;
        java.util.Arrays.sort(fs, (a, b) -> Long.compare(a.lastModified(), b.lastModified()));
        for (java.io.File f : fs) {
            if (total <= CACHE_LIMIT * 9 / 10) break;
            total -= f.length();
            if (!f.delete()) Log.w(TAG, "No se pudo borrar " + f);
        }
    }

    /** Pide una frase al Colab (o la saca de la caché) y la guarda. Devuelve los bytes WAV. */
    static byte[] obtain(android.content.Context ctx, String base, String key, String text) throws Exception {
        java.io.File f = cacheFile(ctx, text);
        if (f.isFile()) {
            byte[] d = readAll(f);
            if (!f.setLastModified(System.currentTimeMillis())) Log.v(TAG, "touch");
            return d;
        }
        if (base == null || base.isEmpty()) throw new java.io.IOException("sin conexión al Colab");
        byte[] d = download(base, key, text);
        java.io.File tmp = new java.io.File(f.getPath() + ".tmp");
        try (java.io.FileOutputStream o = new java.io.FileOutputStream(tmp)) {
            o.write(d);
        }
        if (!tmp.renameTo(f)) Log.w(TAG, "No se pudo guardar " + f);
        return d;
    }

    private static byte[] readAll(java.io.File f) throws java.io.IOException {
        try (InputStream in = new java.io.FileInputStream(f)) {
            ByteArrayOutputStream buf = new ByteArrayOutputStream((int) f.length());
            byte[] b = new byte[65536];
            int n;
            while ((n = in.read(b)) > 0) buf.write(b, 0, n);
            return buf.toByteArray();
        }
    }

    void start(String[] chunks, int from, String url, String key, float speed, String tag) {
        ensureThreads();
        flushTrack();
        synchronized (lock) {
            session++;
            this.chunks = chunks;
            this.tag = tag;
            this.url = url.endsWith("/") ? url.substring(0, url.length() - 1) : url;
            this.key = key;
            this.speed = speed;
            playIndex = from;
            nextFetch = from;
            ready.clear();
            fetching.clear();
            failures = 0;
            running = true;
            lock.notifyAll();
        }
    }

    void stop() {
        synchronized (lock) {
            session++;
            running = false;
            ready.clear();
            fetching.clear();
            lock.notifyAll();
        }
        flushTrack();
        setBuffering(false);
    }

    void release() {
        synchronized (lock) {
            alive = false;
            running = false;
            lock.notifyAll();
        }
        if (playThread != null) playThread.interrupt();
        for (Thread w : workers) if (w != null) w.interrupt();
        synchronized (this) {
            if (track != null) {
                track.release();
                track = null;
            }
        }
    }

    private void ensureThreads() {
        if (playThread == null) {
            playThread = new Thread(this::playerLoop, "colab-reproductor");
            playThread.setPriority(Thread.MAX_PRIORITY);
            playThread.start();
        }
        for (int i = 0; i < WORKERS; i++) {
            if (workers[i] == null) {
                workers[i] = new Thread(this::fetchLoop, "colab-pedidos-" + i);
                workers[i].start();
            }
        }
    }

    private void fetchLoop() {
        while (true) {
            int idx;
            int mySession;
            String text;
            String myUrl;
            String myKey;
            synchronized (lock) {
                while (alive && (!running || nextFetch >= chunks.length || nextFetch - playIndex >= AHEAD)) {
                    try {
                        lock.wait();
                    } catch (InterruptedException e) {
                        if (!alive) break;
                    }
                }
                if (!alive) return;
                idx = nextFetch++;
                fetching.add(idx);
                mySession = session;
                text = chunks[idx];
                myUrl = url;
                myKey = key;
            }

            short[] audio = null;
            String error = null;
            for (int attempt = 0; attempt < 3 && audio == null; attempt++) {
                try {
                    audio = fetch(myUrl, myKey, text);
                } catch (Exception e) {
                    error = e.getMessage();
                    Log.w(TAG, "Frase " + idx + ", intento " + (attempt + 1), e);
                    synchronized (lock) {
                        if (mySession != session) break;
                    }
                    try { Thread.sleep(1500L * (attempt + 1)); } catch (InterruptedException ie) { break; }
                }
            }

            boolean fail = false;
            synchronized (lock) {
                fetching.remove(idx);
                if (mySession == session && running) {
                    if (audio != null) {
                        ready.put(idx, audio);
                        failures = 0;
                    } else {
                        failures++;
                        fail = true;
                    }
                    lock.notifyAll();
                }
            }
            if (fail) {
                stop();
                cb.onError(error != null && error.contains("401")
                        ? "La clave del Colab cambió. Vuelve a conectar en Ajustes → Voz de Colab."
                        : "No pude hablar con el Colab. ¿Sigue encendida la celda 6? (" + error + ")");
            }
        }
    }

    private short[] fetch(String base, String key, String text) throws Exception {
        return parseWav(obtain(ctx, base, key, text));
    }

    private static byte[] download(String base, String key, String text) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(base + "/frase").openConnection();
        c.setConnectTimeout(15000);
        c.setReadTimeout(120000); // una frase larga puede tardar en una GPU lenta
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        c.setRequestProperty("X-Clave", key);
        JSONObject body = new JSONObject();
        body.put("texto", text == null ? "" : text);
        try (OutputStream o = c.getOutputStream()) {
            o.write(body.toString().getBytes(StandardCharsets.UTF_8));
        }
        int code = c.getResponseCode();
        if (code != 200) {
            c.disconnect();
            throw new java.io.IOException("HTTP " + code);
        }
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        try (InputStream in = c.getInputStream()) {
            byte[] b = new byte[16384];
            int n;
            while ((n = in.read(b)) > 0) buf.write(b, 0, n);
        } finally {
            c.disconnect();
        }
        return buf.toByteArray();
    }

    /** WAV PCM 16 bits mono, como lo manda servidor_colab.py. */
    private short[] parseWav(byte[] d) throws java.io.IOException {
        if (d.length < 44 || d[0] != 'R' || d[1] != 'I' || d[8] != 'W') throw new java.io.IOException("audio no válido");
        int pos = 12;
        int rate = 24000;
        while (pos + 8 <= d.length) {
            int size = le32(d, pos + 4);
            String id = new String(d, pos, 4, StandardCharsets.US_ASCII);
            if (id.equals("fmt ")) {
                rate = le32(d, pos + 12);
            } else if (id.equals("data")) {
                int start = pos + 8;
                int n = Math.min(size, d.length - start) / 2;
                short[] out = new short[n];
                for (int i = 0; i < n; i++) out[i] = (short) ((d[start + 2 * i] & 0xff) | (d[start + 2 * i + 1] << 8));
                synchronized (lock) { sampleRate = rate; }
                return out;
            }
            pos += 8 + size + (size & 1);
        }
        throw new java.io.IOException("audio sin datos");
    }

    private static int le32(byte[] d, int i) {
        return (d[i] & 0xff) | (d[i + 1] & 0xff) << 8 | (d[i + 2] & 0xff) << 16 | (d[i + 3] & 0xff) << 24;
    }

    private void playerLoop() {
        while (true) {
            int idx;
            int mySession;
            String myTag;
            short[] audio;
            int rate;
            float mySpeed;
            synchronized (lock) {
                while (alive && (!running || playIndex >= chunks.length || !ready.containsKey(playIndex))) {
                    if (running && playIndex < chunks.length) setBuffering(true);
                    try {
                        lock.wait();
                    } catch (InterruptedException e) {
                        if (!alive) break;
                    }
                }
                if (!alive) return;
                idx = playIndex;
                mySession = session;
                myTag = tag;
                audio = ready.remove(idx);
                rate = sampleRate;
                mySpeed = speed;
            }
            setBuffering(false);
            cb.onStart(myTag, idx);
            boolean completed = play(audio, rate, mySpeed, mySession);
            synchronized (lock) {
                if (mySession == session) {
                    playIndex = idx + 1;
                    lock.notifyAll();
                }
            }
            if (completed) cb.onDone(myTag, idx);
        }
    }

    private boolean play(short[] audio, int rate, float speed, int mySession) {
        AudioTrack t;
        synchronized (this) {
            if (track == null || trackRate != rate) {
                if (track != null) track.release();
                int min = AudioTrack.getMinBufferSize(rate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT);
                track = new AudioTrack.Builder()
                        .setAudioAttributes(new AudioAttributes.Builder()
                                .setUsage(AudioAttributes.USAGE_MEDIA)
                                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                        .setAudioFormat(new AudioFormat.Builder()
                                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                                .setSampleRate(rate)
                                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                        .setBufferSizeInBytes(Math.max(min * 4, rate))
                        .setTransferMode(AudioTrack.MODE_STREAM)
                        .build();
                track.setVolume(volume);
                trackRate = rate;
            }
            t = track;
        }
        try {
            // La velocidad cambia sin volver la voz aguda.
            PlaybackParams pp = new PlaybackParams().setSpeed(Math.max(0.5f, Math.min(3f, speed))).setPitch(1f);
            t.setPlaybackParams(pp);
        } catch (Exception e) {
            Log.w(TAG, "Velocidad no soportada", e);
        }
        if (t.getPlayState() != AudioTrack.PLAYSTATE_PLAYING) t.play();
        int off = 0;
        final int step = rate / 10;
        while (off < audio.length) {
            synchronized (lock) {
                if (mySession != session || !running) return false;
            }
            int n = t.write(audio, off, Math.min(step, audio.length - off));
            if (n <= 0) return false;
            off += n;
        }
        return true;
    }

    private void flushTrack() {
        synchronized (this) {
            if (track != null) {
                try {
                    track.pause();
                    track.flush();
                } catch (IllegalStateException ignored) { }
            }
        }
    }

    private void setBuffering(boolean b) {
        if (buffering == b) return;
        buffering = b;
        cb.onBuffering(b);
    }

    void preview(String text, String url, String key, float speed) {
        start(new String[] { text }, 0, url, key, speed, "muestra");
    }
}
