package com.criollo.audiolibro;

import android.content.Context;
import android.util.Log;

import org.apache.commons.compress.archivers.tar.TarArchiveEntry;
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream;
import org.apache.commons.compress.compressors.bzip2.BZip2CompressorInputStream;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Descarga y ubica los modelos de voz neuronal (sherpa-onnx).
 * Por ahora hay uno: Supertonic 3 (31 idiomas, 10 voces, ~123 MB).
 */
final class VoiceModels {

    static final String SUPERTONIC = "supertonic-3";

    private static final String TAG = "VoiceModels";
    private static final String SUPERTONIC_URL =
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/sherpa-onnx-supertonic-3-tts-int8-2026-05-11.tar.bz2";
    static final String[] SUPERTONIC_FILES = {
            "duration_predictor.int8.onnx",
            "text_encoder.int8.onnx",
            "vector_estimator.int8.onnx",
            "vocoder.int8.onnx",
            "tts.json",
            "unicode_indexer.bin",
            "voice.bin",
    };
    static final long SUPERTONIC_BYTES = 123L * 1024 * 1024;

    interface Progress {
        void onProgress(long done, long total);
    }

    private VoiceModels() { }

    static File dir(Context ctx, String model) {
        return new File(new File(ctx.getFilesDir(), "voices"), model);
    }

    static boolean isInstalled(Context ctx, String model) {
        File d = dir(ctx, model);
        for (String f : SUPERTONIC_FILES) {
            if (!new File(d, f).isFile()) {
                return false;
            }
        }
        return true;
    }

    static void delete(Context ctx, String model) {
        deleteRecursive(dir(ctx, model));
    }

    private static void deleteRecursive(File f) {
        File[] children = f.listFiles();
        if (children != null) {
            for (File c : children) {
                deleteRecursive(c);
            }
        }
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }

    /** Descarga y descomprime el modelo. Bloquea: llamar desde un hilo de fondo. */
    static void download(Context ctx, String model, Progress progress, AtomicBoolean cancelled) throws IOException {
        if (!SUPERTONIC.equals(model)) {
            throw new IOException("Modelo desconocido: " + model);
        }
        File finalDir = dir(ctx, model);
        File tmpDir = new File(finalDir.getParentFile(), model + ".tmp");
        deleteRecursive(tmpDir);
        if (!tmpDir.mkdirs() && !tmpDir.isDirectory()) {
            throw new IOException("No se pudo crear la carpeta de voces");
        }

        HttpURLConnection conn = open(SUPERTONIC_URL);
        long total = conn.getContentLengthLong();
        if (total <= 0) {
            total = SUPERTONIC_BYTES;
        }
        final long totalBytes = total;
        final long[] read = {0};

        try (InputStream raw = new BufferedInputStream(conn.getInputStream(), 1 << 16);
             InputStream counting = new FilterInputStream(raw) {
                 private long lastReport = 0;

                 private void count(long n) throws IOException {
                     if (cancelled.get()) {
                         throw new IOException("cancelado");
                     }
                     if (n > 0) {
                         read[0] += n;
                         if (read[0] - lastReport > 512 * 1024) {
                             lastReport = read[0];
                             progress.onProgress(read[0], totalBytes);
                         }
                     }
                 }

                 @Override
                 public int read() throws IOException {
                     int b = super.read();
                     count(b >= 0 ? 1 : 0);
                     return b;
                 }

                 @Override
                 public int read(byte[] b, int off, int len) throws IOException {
                     int n = super.read(b, off, len);
                     count(n);
                     return n;
                 }
             };
             TarArchiveInputStream tar = new TarArchiveInputStream(new BZip2CompressorInputStream(counting))) {

            TarArchiveEntry entry;
            byte[] buf = new byte[1 << 16];
            while ((entry = tar.getNextEntry()) != null) {
                if (entry.isDirectory()) {
                    continue;
                }
                String name = new File(entry.getName()).getName();
                boolean wanted = false;
                for (String f : SUPERTONIC_FILES) {
                    if (f.equals(name)) {
                        wanted = true;
                        break;
                    }
                }
                if (!wanted) {
                    continue;
                }
                try (OutputStream out = new FileOutputStream(new File(tmpDir, name))) {
                    int n;
                    while ((n = tar.read(buf)) > 0) {
                        out.write(buf, 0, n);
                    }
                }
            }
        } finally {
            conn.disconnect();
        }

        for (String f : SUPERTONIC_FILES) {
            if (!new File(tmpDir, f).isFile()) {
                deleteRecursive(tmpDir);
                throw new IOException("La descarga quedó incompleta (falta " + f + ")");
            }
        }
        deleteRecursive(finalDir);
        if (!tmpDir.renameTo(finalDir)) {
            throw new IOException("No se pudo guardar la voz");
        }
        progress.onProgress(totalBytes, totalBytes);
        Log.i(TAG, "Modelo instalado en " + finalDir);
    }

    /** Abre la URL siguiendo redirecciones (GitHub redirige a otro dominio). */
    private static HttpURLConnection open(String url) throws IOException {
        String current = url;
        for (int i = 0; i < 6; i++) {
            HttpURLConnection c = (HttpURLConnection) new URL(current).openConnection();
            c.setInstanceFollowRedirects(false);
            c.setConnectTimeout(20_000);
            c.setReadTimeout(60_000);
            c.setRequestProperty("User-Agent", "Audiolibro-Android");
            int code = c.getResponseCode();
            if (code >= 300 && code < 400) {
                String loc = c.getHeaderField("Location");
                c.disconnect();
                if (loc == null) {
                    throw new IOException("Redirección sin destino");
                }
                current = new URL(new URL(current), loc).toString();
                continue;
            }
            if (code != 200) {
                c.disconnect();
                throw new IOException("El servidor respondió " + code);
            }
            return c;
        }
        throw new IOException("Demasiadas redirecciones");
    }
}
