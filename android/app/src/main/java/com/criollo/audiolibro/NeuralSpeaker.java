package com.criollo.audiolibro;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.util.Log;

import com.k2fsa.sherpa.onnx.GeneratedAudio;
import com.k2fsa.sherpa.onnx.GenerationConfig;
import com.k2fsa.sherpa.onnx.OfflineTts;
import com.k2fsa.sherpa.onnx.OfflineTtsConfig;
import com.k2fsa.sherpa.onnx.OfflineTtsModelConfig;
import com.k2fsa.sherpa.onnx.OfflineTtsSupertonicModelConfig;
import com.k2fsa.sherpa.onnx.OfflineTtsVitsModelConfig;

import java.io.File;
import java.util.HashMap;
import java.util.Map;

/**
 * Lee con una voz neuronal (Supertonic 3 vía sherpa-onnx) sin internet.
 *
 * Dos hilos: uno genera el audio de los próximos fragmentos y otro lo
 * reproduce con AudioTrack. Así, mientras suena una frase, la siguiente ya
 * se está preparando.
 */
final class NeuralSpeaker {

    interface Callbacks {
        /** El fragmento empezó a sonar. tag identifica la sesión de lectura. */
        void onStart(String tag, int index);

        /** El fragmento terminó de sonar. */
        void onDone(String tag, int index);

        /** Mientras se prepara la voz o el siguiente fragmento. */
        void onBuffering(boolean buffering);

        void onError(String message);
    }

    private static final String TAG = "NeuralSpeaker";
    /** Cuántos fragmentos se preparan por adelantado. */
    private static final int AHEAD = 3;

    private final Context ctx;
    private final Callbacks cb;
    private final Object lock = new Object();

    // Estado protegido por lock.
    private String[] chunks = new String[0];
    private String tag = "";
    private int sid = 0;
    private float speed = 1f;
    private int steps = 6;
    /** Modelo pedido (supertonic-3 o una voz Piper latina) y el que está cargado. */
    private String model = VoiceModels.SUPERTONIC;
    private String loadedModel = null;
    private int playIndex = 0;
    private int genIndex = 0;
    private volatile int session = 0;
    private boolean running = false;
    private boolean alive = true;
    private final Map<Integer, float[]> ready = new HashMap<>();

    private OfflineTts tts;
    private int sampleRate = 44100;
    private AudioTrack track;
    private volatile float volume = 1f;

    /** Volumen de la voz (0–1): lo usa el temporizador para bajarlo poco a poco. */
    void setVolume(float v) {
        volume = v;
        synchronized (this) {
            if (track != null) track.setVolume(v);
        }
    }
    private Thread genThread;
    private Thread playThread;
    private volatile boolean buffering = false;

    NeuralSpeaker(Context ctx, Callbacks cb) {
        this.ctx = ctx.getApplicationContext();
        this.cb = cb;
    }

    /** Empieza a leer desde 'from'. Reemplaza cualquier lectura anterior. */
    void start(String[] chunks, int from, String model, int sid, float speed, int steps, String tag) {
        ensureThreads();
        flushTrack();
        synchronized (lock) {
            this.session++;
            this.chunks = chunks;
            this.tag = tag;
            this.model = model == null ? VoiceModels.SUPERTONIC : model;
            this.sid = sid;
            this.speed = speed;
            this.steps = steps;
            this.playIndex = from;
            this.genIndex = from;
            this.ready.clear();
            this.running = true;
            lock.notifyAll();
        }
    }

    void stop() {
        synchronized (lock) {
            session++;
            running = false;
            ready.clear();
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
        if (genThread != null) {
            genThread.interrupt();
        }
        if (playThread != null) {
            playThread.interrupt();
        }
        synchronized (this) {
            if (track != null) {
                track.release();
                track = null;
            }
        }
        // El modelo se libera en el hilo generador al salir.
    }

    boolean isModelInstalled(String model) {
        return VoiceModels.isInstalled(ctx, model == null ? VoiceModels.SUPERTONIC : model);
    }

    private void ensureThreads() {
        if (genThread == null) {
            genThread = new Thread(this::generatorLoop, "voz-generador");
            genThread.setPriority(Thread.MAX_PRIORITY - 1);
            genThread.start();
        }
        if (playThread == null) {
            playThread = new Thread(this::playerLoop, "voz-reproductor");
            playThread.setPriority(Thread.MAX_PRIORITY);
            playThread.start();
        }
    }

    // ───────────────────────── generación ─────────────────────────

    private boolean loadModel(String wanted) {
        if (tts != null && wanted.equals(loadedModel)) {
            return true;
        }
        if (tts != null) {
            tts.release();
            tts = null;
            loadedModel = null;
        }
        File d = VoiceModels.dir(ctx, wanted);
        if (!VoiceModels.isInstalled(ctx, wanted)) {
            cb.onError("Esa voz no está descargada.");
            return false;
        }
        try {
            OfflineTtsModelConfig modelCfg = new OfflineTtsModelConfig();
            if (VoiceModels.isPiper(wanted)) {
                OfflineTtsVitsModelConfig vits = new OfflineTtsVitsModelConfig();
                vits.setModel(new File(d, VoiceModels.piperOnnx(wanted)).getAbsolutePath());
                vits.setTokens(new File(d, "tokens.txt").getAbsolutePath());
                vits.setNoiseScale(0.667f);
                vits.setNoiseScaleW(0.8f);
                vits.setLengthScale(1.0f);
                modelCfg.setVits(vits);
            } else {
                OfflineTtsSupertonicModelConfig st = new OfflineTtsSupertonicModelConfig();
                st.setDurationPredictor(new File(d, "duration_predictor.int8.onnx").getAbsolutePath());
                st.setTextEncoder(new File(d, "text_encoder.int8.onnx").getAbsolutePath());
                st.setVectorEstimator(new File(d, "vector_estimator.int8.onnx").getAbsolutePath());
                st.setVocoder(new File(d, "vocoder.int8.onnx").getAbsolutePath());
                st.setTtsJson(new File(d, "tts.json").getAbsolutePath());
                st.setUnicodeIndexer(new File(d, "unicode_indexer.bin").getAbsolutePath());
                st.setVoiceStyle(new File(d, "voice.bin").getAbsolutePath());
                modelCfg.setSupertonic(st);
            }
            modelCfg.setNumThreads(Math.max(2, Math.min(4, Runtime.getRuntime().availableProcessors() - 2)));
            modelCfg.setProvider("cpu");

            OfflineTtsConfig config = new OfflineTtsConfig();
            config.setModel(modelCfg);

            long t = System.currentTimeMillis();
            tts = new OfflineTts(null, config);
            sampleRate = tts.sampleRate();
            loadedModel = wanted;
            Log.i(TAG, "Modelo " + wanted + " cargado en " + (System.currentTimeMillis() - t) + " ms, " + sampleRate + " Hz");
            return true;
        } catch (Throwable e) {
            Log.e(TAG, "No se pudo cargar la voz", e);
            tts = null;
            loadedModel = null;
            cb.onError("No se pudo cargar la voz neuronal: " + e.getMessage());
            return false;
        }
    }

    private void generatorLoop() {
        while (true) {
            int idx;
            int mySession;
            String text;
            int mySid;
            float mySpeed;
            int mySteps;
            String myModel;
            synchronized (lock) {
                while (alive && (!running || genIndex >= chunks.length || genIndex - playIndex >= AHEAD)) {
                    try {
                        lock.wait();
                    } catch (InterruptedException e) {
                        if (!alive) {
                            break;
                        }
                    }
                }
                if (!alive) {
                    break;
                }
                idx = genIndex;
                mySession = session;
                text = chunks[idx];
                mySid = sid;
                mySpeed = speed;
                mySteps = steps;
                myModel = model;
            }

            if (!loadModel(myModel)) {
                synchronized (lock) {
                    running = false;
                }
                continue;
            }

            float[] audio;
            try {
                audio = generate(text, myModel, mySid, mySpeed, mySteps);
            } catch (Throwable e) {
                Log.e(TAG, "Error generando el fragmento " + idx, e);
                audio = new float[0];
            }

            synchronized (lock) {
                if (mySession == session && running) {
                    ready.put(idx, audio);
                    genIndex = idx + 1;
                    lock.notifyAll();
                }
            }
        }
        if (tts != null) {
            tts.release();
            tts = null;
        }
    }

    private float[] generate(String text, String which, int sid, float speed, int steps) {
        String clean = text == null ? "" : text.trim();
        if (clean.isEmpty()) {
            return new float[0];
        }
        if (VoiceModels.isPiper(which)) {
            // Piper: la app convierte el texto en fonemas (sherpa-onnx 2.x ya no trae espeak).
            String ipa = SpanishG2P.toIpa(clean);
            if (ipa.isEmpty()) return new float[0];
            int[] cps = ipa.codePoints().toArray();
            GenerationConfig pg = new GenerationConfig();
            pg.setSid(0);
            pg.setSpeed(speed);
            pg.setPhonemeCodepoints(new int[][] { cps });
            return tts.generateWithConfig(clean, pg).getSamples();
        }
        GenerationConfig gc = new GenerationConfig();
        gc.setSid(sid);
        gc.setSpeed(speed);
        gc.setNumSteps(steps);
        gc.setSilenceScale(0.2f);
        Map<String, String> extra = new HashMap<>();
        extra.put("lang", "es");
        gc.setExtra(extra);
        GeneratedAudio a = tts.generateWithConfig(clean, gc);
        return a.getSamples();
    }

    // ───────────────────────── reproducción ─────────────────────────

    private AudioTrack track() {
        synchronized (this) {
            if (track == null || track.getSampleRate() != sampleRate) {
                if (track != null) {
                    track.release();
                }
                int min = AudioTrack.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_FLOAT);
                track = new AudioTrack.Builder()
                        .setAudioAttributes(new AudioAttributes.Builder()
                                .setUsage(AudioAttributes.USAGE_MEDIA)
                                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                                .build())
                        .setAudioFormat(new AudioFormat.Builder()
                                .setEncoding(AudioFormat.ENCODING_PCM_FLOAT)
                                .setSampleRate(sampleRate)
                                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                                .build())
                        .setBufferSizeInBytes(Math.max(min, sampleRate * 4 / 2))
                        .setTransferMode(AudioTrack.MODE_STREAM)
                        .build();
                track.setVolume(volume);
            }
            return track;
        }
    }

    private void flushTrack() {
        synchronized (this) {
            if (track != null && track.getState() == AudioTrack.STATE_INITIALIZED) {
                try {
                    track.pause();
                    track.flush();
                } catch (IllegalStateException ignored) {
                    // ya estaba detenido
                }
            }
        }
    }

    private void setBuffering(boolean b) {
        if (buffering != b) {
            buffering = b;
            cb.onBuffering(b);
        }
    }

    private void playerLoop() {
        while (true) {
            int idx;
            int mySession;
            String myTag;
            float[] audio;
            synchronized (lock) {
                while (alive && (!running || playIndex >= chunks.length || !ready.containsKey(playIndex))) {
                    if (running && playIndex < chunks.length) {
                        setBuffering(true);
                    }
                    try {
                        lock.wait();
                    } catch (InterruptedException e) {
                        if (!alive) {
                            break;
                        }
                    }
                }
                if (!alive) {
                    break;
                }
                idx = playIndex;
                mySession = session;
                myTag = tag;
                audio = ready.remove(idx);
            }
            setBuffering(false);

            cb.onStart(myTag, idx);
            boolean completed = play(audio, mySession);

            synchronized (lock) {
                if (mySession == session) {
                    playIndex = idx + 1;
                    lock.notifyAll();
                }
            }
            if (completed) {
                cb.onDone(myTag, idx);
            }
        }
    }

    /** Escribe el audio y espera a que termine de sonar. false si se interrumpió. */
    private boolean play(float[] audio, int mySession) {
        if (audio == null || audio.length == 0) {
            return session == mySession;
        }
        AudioTrack t = track();
        try {
            if (t.getPlayState() != AudioTrack.PLAYSTATE_PLAYING) {
                t.play();
            }
            long startHead = t.getPlaybackHeadPosition() & 0xffffffffL;
            int offset = 0;
            final int block = 2048;
            while (offset < audio.length) {
                if (session != mySession) {
                    return false;
                }
                int n = Math.min(block, audio.length - offset);
                // Sin bloqueo: si se pausa a mitad, el hilo no se queda colgado.
                int w = t.write(audio, offset, n, AudioTrack.WRITE_NON_BLOCKING);
                if (w < 0) {
                    Log.w(TAG, "AudioTrack.write devolvió " + w);
                    return false;
                }
                if (w == 0) {
                    if (session != mySession) {
                        return false;
                    }
                    if (t.getPlayState() != AudioTrack.PLAYSTATE_PLAYING) {
                        t.play();
                    }
                    Thread.sleep(10);
                    continue;
                }
                offset += w;
            }
            // Esperar a que suene todo lo escrito (para resaltar la frase correcta).
            long target = startHead + audio.length;
            long deadline = System.currentTimeMillis() + (audio.length * 1000L / sampleRate) + 2000;
            while (session == mySession && System.currentTimeMillis() < deadline) {
                long head = t.getPlaybackHeadPosition() & 0xffffffffL;
                if (head >= target) {
                    break;
                }
                Thread.sleep(15);
            }
            return session == mySession;
        } catch (InterruptedException e) {
            return false;
        } catch (IllegalStateException e) {
            Log.w(TAG, "AudioTrack en mal estado", e);
            synchronized (this) {
                if (track != null) {
                    track.release();
                    track = null;
                }
            }
            return false;
        }
    }

    /** Reproduce una muestra corta (para elegir voz) sin tocar la lectura. */
    void preview(String text, String model, int sid, float speed, int steps) {
        start(new String[]{text}, 0, model, sid, speed, steps, "muestra");
    }
}
