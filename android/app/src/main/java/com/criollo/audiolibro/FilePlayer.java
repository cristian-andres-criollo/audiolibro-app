package com.criollo.audiolibro;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.media.PlaybackParams;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Log;

import androidx.annotation.Nullable;

/**
 * Reproduce un audiolibro ya grabado (MP3 por capítulo, generado con la voz clonada en Colab).
 * Sabe en qué segundo empieza cada frase, así que avisa al servicio igual que las voces:
 * onStart/onDone por fragmento, y el resto (resaltado, fin de capítulo, temporizador) funciona igual.
 * Todo corre en el hilo principal.
 */
class FilePlayer {
    private static final String TAG = "FilePlayer";
    private static final long TICK_MS = 120;

    private final Context ctx;
    private final NeuralSpeaker.Callbacks cb;
    private final Handler main = new Handler(Looper.getMainLooper());

    private String[] files = new String[0];
    private int[] chunkFile = new int[0];
    private double[] chunkStart = new double[0];

    @Nullable private MediaPlayer mp;
    private float volume = 1f;

    void setVolume(float v) {
        volume = v;
        if (mp != null) mp.setVolume(v, v);
    }
    private int openFile = -1;
    private int current = -1;
    private String tag = "";
    private float rate = 1f;
    private boolean active = false;

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            if (!active || mp == null) return;
            double pos;
            try { pos = mp.getCurrentPosition() / 1000.0; } catch (IllegalStateException e) { return; }
            while (current + 1 < chunkFile.length && chunkFile[current + 1] == openFile && pos >= chunkStart[current + 1]) {
                int done = current;
                current++;
                cb.onDone(tag, done);
                if (!active) return; // el servicio pudo pausar (fin de capítulo)
                cb.onStart(tag, current);
            }
            main.postDelayed(this, TICK_MS);
        }
    };

    FilePlayer(Context ctx, NeuralSpeaker.Callbacks cb) {
        this.ctx = ctx;
        this.cb = cb;
    }

    void setBook(String[] files, int[] chunkFile, double[] chunkStart) {
        stop();
        releasePlayer();
        this.files = files;
        this.chunkFile = chunkFile;
        this.chunkStart = chunkStart;
    }

    boolean hasBook() { return files.length > 0 && chunkFile.length > 0; }

    void start(int index, float rate, String tag) {
        if (!hasBook()) return;
        this.tag = tag;
        this.rate = rate;
        index = Math.max(0, Math.min(chunkFile.length - 1, index));
        active = true;
        main.removeCallbacks(tick);
        try {
            open(chunkFile[index]);
            seekTo(chunkStart[index]);
            mp.start();
            applyRate();
        } catch (Exception e) {
            Log.e(TAG, "No se pudo reproducir", e);
            active = false;
            cb.onError("No se pudo abrir el audio del libro. Vuelve a importarlo.");
            return;
        }
        current = index;
        cb.onStart(tag, index);
        main.postDelayed(tick, TICK_MS);
    }

    void stop() {
        active = false;
        main.removeCallbacks(tick);
        if (mp != null) {
            try { if (mp.isPlaying()) mp.pause(); } catch (IllegalStateException ignored) { }
        }
    }

    void setRate(float r) {
        rate = r;
        if (active) applyRate();
    }

    void release() {
        stop();
        releasePlayer();
    }

    // ───────────── internos ─────────────

    private void open(int file) throws Exception {
        if (mp != null && openFile == file) return;
        releasePlayer();
        MediaPlayer p = new MediaPlayer();
        p.setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build());
        p.setWakeMode(ctx, PowerManager.PARTIAL_WAKE_LOCK);
        p.setDataSource(files[file]);
        p.prepare(); // archivo local: es rápido
        p.setOnCompletionListener(x -> main.post(this::onFileEnd));
        p.setOnErrorListener((x, what, extra) -> {
            Log.e(TAG, "Error de audio " + what + "/" + extra);
            main.post(() -> {
                active = false;
                cb.onError("Falló la reproducción del audio (" + what + ").");
            });
            return true;
        });
        mp = p;
        mp.setVolume(volume, volume);
        openFile = file;
    }

    private void seekTo(double seconds) {
        int ms = (int) Math.round(seconds * 1000);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) mp.seekTo(ms, MediaPlayer.SEEK_CLOSEST);
        else mp.seekTo(ms);
    }

    private void applyRate() {
        if (mp == null) return;
        try {
            PlaybackParams pp = mp.getPlaybackParams();
            pp.setSpeed(rate);
            pp.setPitch(1f);
            mp.setPlaybackParams(pp);
        } catch (Exception e) {
            Log.w(TAG, "No se pudo cambiar la velocidad", e);
        }
    }

    private void onFileEnd() {
        if (!active) return;
        main.removeCallbacks(tick);
        // Termina las frases que quedaban de este archivo.
        while (current + 1 < chunkFile.length && chunkFile[current + 1] == openFile) {
            cb.onDone(tag, current);
            if (!active) return;
            current++;
            cb.onStart(tag, current);
        }
        int last = current;
        cb.onDone(tag, last);
        if (!active) return;
        if (last + 1 >= chunkFile.length) {
            active = false; // fin del libro: el servicio ya recibió onDone del último
            return;
        }
        start(last + 1, rate, tag);
    }

    private void releasePlayer() {
        if (mp != null) {
            try { mp.release(); } catch (Exception ignored) { }
        }
        mp = null;
        openFile = -1;
    }
}
