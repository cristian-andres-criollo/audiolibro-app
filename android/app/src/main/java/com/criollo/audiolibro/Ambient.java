package com.criollo.audiolibro;

import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.util.Log;

import java.util.Random;

/**
 * Sonido de fondo opcional (lluvia, fogata, olas o ruido suave), generado en el celular
 * y repetido sin cortes debajo de la voz.
 */
final class Ambient {
    private static final String TAG = "Ambient";
    private static final int SR = 22050;
    private static final int SECONDS = 20;

    private AudioTrack track;
    private String kind = "";
    private float volume = 0.25f;
    private float fade = 1f;
    private boolean playing = false;

    static boolean valid(String k) {
        return "lluvia".equals(k) || "fogata".equals(k) || "olas".equals(k) || "ruido".equals(k);
    }

    synchronized void set(String k, float vol) {
        volume = Math.max(0f, Math.min(1f, vol));
        String want = valid(k) ? k : "";
        if (!want.equals(kind)) {
            release();
            kind = want;
            if (playing) start();
        } else {
            applyVolume();
        }
    }

    synchronized void setFade(float f) {
        fade = f;
        applyVolume();
    }

    synchronized void play() {
        playing = true;
        start();
    }

    synchronized void pause() {
        playing = false;
        if (track != null) {
            try { track.pause(); } catch (IllegalStateException ignored) { }
        }
    }

    synchronized void release() {
        if (track != null) {
            try { track.release(); } catch (Exception ignored) { }
            track = null;
        }
    }

    private void applyVolume() {
        if (track != null) track.setVolume(volume * fade);
    }

    private void start() {
        if (kind.isEmpty()) return;
        try {
            if (track == null) {
                short[] pcm = render(kind);
                track = new AudioTrack.Builder()
                        .setAudioAttributes(new AudioAttributes.Builder()
                                .setUsage(AudioAttributes.USAGE_MEDIA)
                                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
                        .setAudioFormat(new AudioFormat.Builder()
                                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                                .setSampleRate(SR)
                                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                        .setBufferSizeInBytes(pcm.length * 2)
                        .setTransferMode(AudioTrack.MODE_STATIC)
                        .build();
                track.write(pcm, 0, pcm.length);
                track.setLoopPoints(0, pcm.length, -1);
            }
            applyVolume();
            track.play();
        } catch (Exception e) {
            Log.w(TAG, "No se pudo poner el sonido de fondo", e);
            release();
        }
    }

    /** Genera el sonido. El final se funde con el comienzo para que la repetición no se note. */
    static short[] render(String kind) {
        int n = SR * SECONDS;
        int xf = SR; // 1 s de fundido
        float[] a = new float[n + xf];
        Random r = new Random(7);
        float brown = 0, b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
        float lp = 0;
        float crackle = 0;
        for (int i = 0; i < a.length; i++) {
            float w = r.nextFloat() * 2 - 1;
            brown = (brown + 0.02f * w) / 1.02f;
            // Ruido rosa (filtro de Paul Kellet).
            b0 = 0.99886f * b0 + w * 0.0555179f;
            b1 = 0.99332f * b1 + w * 0.0750759f;
            b2 = 0.96900f * b2 + w * 0.1538520f;
            b3 = 0.86650f * b3 + w * 0.3104856f;
            b4 = 0.55000f * b4 - w * 0.5329522f;
            b5 = -0.7616f * b5 - w * 0.0168980f;
            float pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362f) * 0.11f;
            b6 = w * 0.115926f;
            float t = (float) i / SR;
            float v;
            switch (kind) {
                case "lluvia": {
                    // Rosa con agudos suaves y gotas sueltas.
                    lp += 0.35f * (pink - lp);
                    v = (pink - 0.6f * lp) * 0.9f;
                    if (r.nextFloat() < 0.0009f) crackle = 0.35f + r.nextFloat() * 0.4f;
                    v += crackle * (r.nextFloat() * 2 - 1) * 0.5f;
                    crackle *= 0.985f;
                    break;
                }
                case "fogata": {
                    v = brown * 3.2f;
                    if (r.nextFloat() < 0.00045f) crackle = 0.5f + r.nextFloat() * 0.5f;
                    v += crackle * (r.nextFloat() * 2 - 1);
                    crackle *= 0.93f;
                    break;
                }
                case "olas": {
                    double env = Math.pow(Math.sin(Math.PI * t / 10.0), 2); // una ola cada 10 s
                    lp += 0.08f * (pink - lp);
                    v = (float) ((0.25 + 0.75 * env) * (lp * 2.2f + brown * 1.5f));
                    break;
                }
                default:
                    v = brown * 3.5f;
            }
            a[i] = v;
        }
        // Normaliza y funde el final con el comienzo.
        float peak = 1e-6f;
        for (float v : a) peak = Math.max(peak, Math.abs(v));
        short[] out = new short[n];
        for (int i = 0; i < n; i++) {
            float v = a[i];
            if (i < xf) {
                float k = (float) i / xf;
                v = v * k + a[n + i] * (1 - k);
            }
            out[i] = (short) Math.max(-32767, Math.min(32767, v / peak * 0.8f * 32767));
        }
        return out;
    }
}
