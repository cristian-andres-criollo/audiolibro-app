package com.criollo.audiolibro;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Binder;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;
import android.support.v4.media.MediaBrowserCompat;
import android.support.v4.media.MediaDescriptionCompat;
import android.support.v4.media.MediaMetadataCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;
import android.util.Log;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import androidx.media.MediaBrowserServiceCompat;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

import java.util.Locale;
import java.util.Set;

/**
 * Servicio en primer plano que lee el libro con el motor de voz de Android.
 * No depende del WebView: sigue leyendo con la pantalla apagada o la app en
 * segundo plano, y responde a los controles de la notificación, la pantalla
 * de bloqueo y los audífonos (MediaSession).
 */
public class ReaderService extends MediaBrowserServiceCompat implements TextToSpeech.OnInitListener {

    public interface Listener {
        void onProgress(String bookId, int index);
        void onState(boolean playing, String reason, @Nullable String message);
        void onBuffering(boolean buffering);
    }

    public class LocalBinder extends Binder {
        ReaderService get() { return ReaderService.this; }
    }

    private static final String TAG = "ReaderService";
    private static final String CHANNEL_ID = "lectura";
    private static final int NOTIFICATION_ID = 7;
    private static final String PREFS = "reader";
    private static final int QUEUE_AHEAD = 2;

    static final String ACTION_PLAY = "com.criollo.audiolibro.PLAY";
    static final String ACTION_PAUSE = "com.criollo.audiolibro.PAUSE";
    static final String ACTION_NEXT = "com.criollo.audiolibro.NEXT";
    static final String ACTION_PREV = "com.criollo.audiolibro.PREV";
    static final String ACTION_STOP = "com.criollo.audiolibro.STOP";
    /** Desde el widget: leer o pausar, y una frase atrás. */
    static final String ACTION_TOGGLE = "com.criollo.audiolibro.TOGGLE";
    static final String ACTION_BACK = "com.criollo.audiolibro.BACK";
    private static final String ROOT = "raiz";

    private final IBinder binder = new LocalBinder();
    private final Handler main = new Handler(Looper.getMainLooper());

    private TextToSpeech tts;
    private boolean ttsReady = false;
    private boolean pendingPlay = false;
    @Nullable private Listener listener;

    private String bookId = null;
    private String title = "";
    @Nullable private android.graphics.Bitmap art;
    private int[] sectionStarts = new int[0];
    private String[] sectionTitles = new String[0];
    private int lastSection = -2;
    private String[] chunks = new String[0];
    private int index = 0;
    private float rate = 1f;
    @Nullable private String voiceName = null;
    private boolean playing = false;
    private boolean foreground = false;

    /** Voz neuronal (sherpa-onnx). Si useNeural es false se usa la voz del sistema. */
    private NeuralSpeaker neural;
    private boolean useNeural = false;
    /** Voz clonada en vivo desde el Colab (servidor_colab.py). */
    private RemoteSpeaker remote;
    private boolean useRemote = false;
    static final String COLAB_PREFIX = "colab:";
    private int neuralSid = 0;
    private String neuralModel = VoiceModels.SUPERTONIC;
    private int neuralSteps = 6;
    static final String NEURAL_PREFIX = "neural:";

    /** Audiolibro ya grabado (voz clonada): si useFiles es true se reproducen sus MP3. */
    private FilePlayer files;
    private boolean useFiles = false;

    /** Cada vez que se reinicia la cola sube; los callbacks viejos se ignoran. */
    private int generation = 0;
    private int queuedUpTo = -1;
    private int stopAt = -1;

    private MediaSessionCompat session;
    private PowerManager.WakeLock wakeLock;
    private AudioManager audioManager;
    @Nullable private AudioFocusRequest focusRequest;
    private boolean resumeOnFocusGain = false;
    private boolean noisyRegistered = false;
    private final Runnable sleepRunnable = () -> pauseInternal("sleep");
    /** Temporizador suave: los últimos segundos el volumen baja poco a poco. */
    private static final long FADE_MS = 30_000;
    private long sleepAt = 0;
    private float fade = 1f;
    private final Runnable fadeRunnable = new Runnable() {
        @Override public void run() {
            long left = sleepAt - System.currentTimeMillis();
            if (sleepAt == 0 || left <= 0) return;
            setFade(Math.max(0.08f, (float) left / FADE_MS));
            main.postDelayed(this, 500);
        }
    };
    private final Ambient ambient = new Ambient();

    private final BroadcastReceiver noisyReceiver = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                pauseInternal("noisy");
            }
        }
    };

    private final AudioManager.OnAudioFocusChangeListener focusListener = change -> main.post(() -> {
        switch (change) {
            case AudioManager.AUDIOFOCUS_LOSS:
                resumeOnFocusGain = false;
                pauseInternal("focus");
                break;
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT:
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK:
                // Llamada, navegación GPS, notificación: se pausa y se retoma solo.
                if (playing) {
                    resumeOnFocusGain = true;
                    pauseInternal("focus");
                }
                break;
            case AudioManager.AUDIOFOCUS_GAIN:
                if (resumeOnFocusGain) {
                    resumeOnFocusGain = false;
                    play();
                }
                break;
            default:
                break;
        }
    });

    // ───────────────────────── ciclo de vida ─────────────────────────

    @Override
    public void onCreate() {
        super.onCreate();
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "audiolibro:lectura");
        wakeLock.setReferenceCounted(false);
        createChannel();
        setupSession();
        setSessionToken(session.getSessionToken());
        tts = new TextToSpeech(this, this);
        NeuralSpeaker.Callbacks callbacks = new NeuralSpeaker.Callbacks() {
            @Override public void onStart(String tag, int index) { main.post(() -> onUtteranceStart(tag + SEP + index)); }
            @Override public void onDone(String tag, int index) { main.post(() -> onUtteranceDone(tag + SEP + index)); }
            @Override public void onBuffering(boolean b) { main.post(() -> { if (listener != null) listener.onBuffering(b); }); }
            @Override public void onError(String message) {
                main.post(() -> {
                    pauseInternal("error");
                    if (listener != null) listener.onState(false, "error", message);
                });
            }
        };
        neural = new NeuralSpeaker(this, callbacks);
        remote = new RemoteSpeaker(this, callbacks);
        SharedPreferences ap = getSharedPreferences(PREFS, MODE_PRIVATE);
        ambient.set(ap.getString("ambient", ""), ap.getFloat("ambient_vol", 0.25f));
        // El reproductor de archivos llama en el hilo principal: sin post, para no desordenar inicio y fin.
        files = new FilePlayer(this, new NeuralSpeaker.Callbacks() {
            @Override public void onStart(String tag, int index) { onUtteranceStart(tag + SEP + index); }
            @Override public void onDone(String tag, int index) { onUtteranceDone(tag + SEP + index); }
            @Override public void onBuffering(boolean b) { }
            @Override public void onError(String message) { callbacks.onError(message); }
        });
    }

    @Override
    public IBinder onBind(Intent intent) {
        // Android Auto (y otros controles) entran por MediaBrowserService; la app, por el binder local.
        if (intent != null && SERVICE_INTERFACE.equals(intent.getAction())) return super.onBind(intent);
        return binder;
    }

    @Override
    public boolean onUnbind(Intent intent) {
        // Si no está leyendo y nadie la usa, el servicio puede morir tranquilo.
        if (!playing) stopSelf();
        return true;
    }

    @Override
    public void onRebind(Intent intent) { super.onRebind(intent); }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (action != null) {
            switch (action) {
                case ACTION_PLAY: play(); break;
                case ACTION_TOGGLE:
                    // Llegó con startForegroundService: hay que pasar a primer plano ya, aunque luego se pause.
                    forceForeground();
                    if (playing) pauseInternal("user");
                    else play();
                    if (!playing) dropForeground();
                    break;
                case ACTION_BACK:
                    forceForeground();
                    if (chunks.length == 0) restoreLast();
                    seek(index - 1);
                    if (!playing) dropForeground();
                    break;
                case ACTION_PAUSE: pauseInternal("user"); break;
                case ACTION_NEXT:
                    forceForeground();
                    if (chunks.length == 0) restoreLast();
                    seek(index + 1);
                    if (!playing) dropForeground();
                    break;
                case ACTION_PREV: seek(index - 1); break;
                case ACTION_STOP:
                    pauseInternal("user");
                    removeNotification();
                    stopSelf();
                    break;
                default: break;
            }
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // Si deslizan la app desde recientes estando en pausa, se cierra todo.
        if (!playing) {
            removeNotification();
            stopSelf();
        }
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        main.removeCallbacksAndMessages(null);
        if (tts != null) {
            tts.stop();
            tts.shutdown();
        }
        neural.release();
        remote.release();
        ambient.release();
        files.release();
        releaseFocus();
        if (wakeLock.isHeld()) wakeLock.release();
        session.setActive(false);
        session.release();
        super.onDestroy();
    }

    // ───────────────────────── motor de voz ─────────────────────────

    @Override
    public void onInit(int status) {
        main.post(() -> {
            if (status != TextToSpeech.SUCCESS) {
                Log.e(TAG, "No se pudo iniciar el motor de voz: " + status);
                notifyState(false, "error");
                return;
            }
            ttsReady = true;
            tts.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build());
            tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                @Override public void onStart(String id) { main.post(() -> onUtteranceStart(id)); }
                @Override public void onDone(String id) { main.post(() -> onUtteranceDone(id)); }
                @Override public void onError(String id) { main.post(() -> onUtteranceDone(id)); }
                @Override public void onError(String id, int code) {
                    Log.w(TAG, "Error de voz " + code + " en " + id);
                    main.post(() -> onUtteranceDone(id));
                }
            });
            applyVoice();
            if (pendingPlay) {
                pendingPlay = false;
                if (playing && !useNeural && !useRemote) speakFrom(index);
            }
        });
    }

    /** "neural:piper-es-mx-ald:0" → "piper-es-mx-ald". */
    static String modelOf(String voice) {
        String[] p = voice.split(":");
        return p.length >= 3 ? p[1] : VoiceModels.SUPERTONIC;
    }

    static int sidOf(String voice) {
        try { return Integer.parseInt(voice.substring(voice.lastIndexOf(':') + 1)); } catch (NumberFormatException e) { return 0; }
    }

    /** "neural:supertonic-3:4" → voz neuronal 4; cualquier otro nombre → voz del sistema. */
    private void parseVoice(@Nullable String voice) {
        useRemote = voice != null && voice.startsWith(COLAB_PREFIX);
        if (useRemote) {
            useNeural = false;
            voiceName = null;
            return;
        }
        if (voice != null && voice.startsWith(NEURAL_PREFIX)) {
            useNeural = true;
            neuralModel = modelOf(voice);
            neuralSid = sidOf(voice);
            voiceName = null;
        } else {
            useNeural = false;
            voiceName = voice;
        }
    }

    private void applyVoice() {
        if (!ttsReady) return;
        tts.setSpeechRate(rate);
        boolean set = false;
        if (voiceName != null) {
            try {
                Set<Voice> voices = tts.getVoices();
                if (voices != null) {
                    for (Voice v : voices) {
                        if (v.getName().equals(voiceName)) {
                            set = tts.setVoice(v) == TextToSpeech.SUCCESS;
                            break;
                        }
                    }
                }
            } catch (Exception e) {
                Log.w(TAG, "No se pudo elegir la voz", e);
            }
        }
        if (!set) {
            Locale device = Locale.getDefault();
            Locale es = "es".equals(device.getLanguage()) ? device : new Locale("es", "US");
            int r = tts.setLanguage(es);
            if (r == TextToSpeech.LANG_MISSING_DATA || r == TextToSpeech.LANG_NOT_SUPPORTED) {
                tts.setLanguage(new Locale("es"));
            }
        }
    }

    @Nullable
    Set<Voice> getVoices() {
        if (!ttsReady) return null;
        try { return tts.getVoices(); } catch (Exception e) { return null; }
    }

    boolean isTtsReady() { return ttsReady; }

    private static final String SEP = "#";

    private void speakFrom(int start) {
        if (useFiles) {
            generation++;
            if (ttsReady) tts.stop();
            neural.stop();
            remote.stop();
            files.start(start, rate, String.valueOf(generation));
            return;
        }
        files.stop();
        if (useRemote) {
            generation++;
            if (ttsReady) tts.stop();
            neural.stop();
            SharedPreferences p = getSharedPreferences(PREFS, MODE_PRIVATE);
            remote.start(chunks, start, p.getString("colab_url", ""), p.getString("colab_key", ""), rate, String.valueOf(generation));
            return;
        }
        remote.stop();
        if (useNeural) {
            generation++;
            if (ttsReady) tts.stop();
            neural.start(chunks, start, neuralModel, neuralSid, rate, neuralSteps, String.valueOf(generation));
            return;
        }
        neural.stop();
        if (!ttsReady) { pendingPlay = true; return; }
        generation++;
        tts.stop();
        queuedUpTo = start - 1;
        enqueueAhead(true);
    }

    private void enqueueAhead(boolean flush) {
        int limit = Math.min(index + QUEUE_AHEAD, chunks.length - 1);
        boolean first = flush;
        while (queuedUpTo < limit) {
            int q = queuedUpTo + 1;
            String text = chunks[q];
            if (text == null || text.trim().isEmpty()) text = " ";
            Bundle params = new Bundle();
            params.putInt(TextToSpeech.Engine.KEY_PARAM_STREAM, AudioManager.STREAM_MUSIC);
            params.putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, fade);
            tts.speak(text, first ? TextToSpeech.QUEUE_FLUSH : TextToSpeech.QUEUE_ADD, params, generation + SEP + q);
            first = false;
            queuedUpTo = q;
        }
    }

    /** Devuelve el índice del fragmento, o -1 si es de una cola vieja. */
    private int parse(String id) {
        if (id == null) return -1;
        int sep = id.indexOf(SEP);
        if (sep < 0) return -1;
        try {
            int gen = Integer.parseInt(id.substring(0, sep));
            if (gen != generation) return -1;
            return Integer.parseInt(id.substring(sep + 1));
        } catch (NumberFormatException e) {
            return -1;
        }
    }

    private void onUtteranceStart(String id) {
        int q = parse(id);
        if (q < 0 || !playing) return;
        index = q;
        savePosition();
        if (!useNeural && !useFiles && !useRemote) enqueueAhead(false);
        updateSessionAndNotification();
        if (listener != null) listener.onProgress(bookId, index);
    }

    private void onUtteranceDone(String id) {
        int q = parse(id);
        if (q < 0 || !playing) return;
        if (stopAt >= 0 && q + 1 >= stopAt) {
            stopAt = -1;
            index = Math.min(q + 1, chunks.length - 1);
            savePosition();
            if (listener != null) listener.onProgress(bookId, index);
            pauseInternal("sleep");
            return;
        }
        if (q >= chunks.length - 1) {
            index = chunks.length - 1;
            savePosition();
            pauseInternal("ended");
        }
    }

    // ───────────────────────── API para el plugin ─────────────────────────

    void setListener(@Nullable Listener l) { listener = l; }

    void load(String bookId, String title, String[] chunks, int index, float rate, @Nullable String voice,
              @Nullable String[] audioFiles, @Nullable int[] chunkFile, @Nullable double[] chunkStart) {
        if (playing) pauseInternal("user");
        useFiles = audioFiles != null && chunkFile != null && chunkStart != null && audioFiles.length > 0
                && chunkFile.length == chunks.length && chunkStart.length == chunks.length;
        if (useFiles) files.setBook(audioFiles, chunkFile, chunkStart);
        else files.setBook(new String[0], new int[0], new double[0]);
        if (!bookId.equals(this.bookId)) {
            art = null;
            sectionStarts = new int[0];
            sectionTitles = new String[0];
        }
        lastSection = -2;
        this.bookId = bookId;
        this.title = title != null ? title : "";
        this.chunks = chunks;
        this.index = clamp(index);
        this.rate = rate;
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putFloat("rate", rate).putString("voice", voice).apply();
        parseVoice(voice);
        this.stopAt = -1;
        main.removeCallbacks(sleepRunnable);
        applyVoice();
        savePosition();
        updateSessionAndNotification();
        persist(audioFiles, chunkFile, chunkStart);
    }

    void play() {
        if (chunks.length == 0 && !restoreLast()) return;
        if (!requestFocus()) {
            notifyState(false, "focus");
            return;
        }
        playing = true;
        applyVoice();
        wakeLock.acquire(6 * 60 * 60 * 1000L);
        registerNoisy();
        session.setActive(true);
        startForegroundCompat();
        speakFrom(index);
        ambient.play();
        updateSessionAndNotification();
        notifyState(true, "user");
    }

    void pause() { pauseInternal("user"); }

    private void pauseInternal(String reason) {
        boolean was = playing;
        playing = false;
        generation++;
        if (ttsReady) tts.stop();
        neural.stop();
        remote.stop();
        files.stop();
        if (wakeLock.isHeld()) wakeLock.release();
        unregisterNoisy();
        if (!"focus".equals(reason) || !resumeOnFocusGain) releaseFocus();
        main.removeCallbacks(sleepRunnable);
        main.removeCallbacks(fadeRunnable);
        sleepAt = 0;
        ambient.pause();
        setFade(1f);
        savePosition();
        if (foreground) {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_DETACH);
            foreground = false;
        }
        updateSessionAndNotification();
        if (was || "ended".equals(reason)) notifyState(false, reason);
    }

    void seek(int i) {
        if (chunks.length == 0) return;
        index = clamp(i);
        savePosition();
        if (playing) speakFrom(index);
        updateSessionAndNotification();
        if (listener != null) listener.onProgress(bookId, index);
    }

    void setRate(float r) {
        rate = r;
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putFloat("rate", r).apply();
        applyVoice();
        if (useFiles) { files.setRate(r); return; }
        if (playing) speakFrom(index);
    }

    void setVoice(@Nullable String voice) {
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString("voice", voice).apply();
        if (useFiles) return; // el audiolibro grabado ya tiene su voz
        parseVoice(voice);
        applyVoice();
        if (playing) speakFrom(index);
    }

    void setSleepTimer(double minutes) { setSleepTimer(minutes, true); }

    void setSleepTimer(double minutes, boolean smooth) {
        main.removeCallbacks(sleepRunnable);
        main.removeCallbacks(fadeRunnable);
        sleepAt = 0;
        setFade(1f);
        if (minutes > 0) {
            long ms = (long) (minutes * 60_000);
            main.postDelayed(sleepRunnable, ms);
            if (smooth) {
                sleepAt = System.currentTimeMillis() + ms;
                main.postDelayed(fadeRunnable, Math.max(0, ms - FADE_MS));
            }
        }
    }

    private void setFade(float f) {
        fade = f;
        neural.setVolume(f);
        remote.setVolume(f);
        files.setVolume(f);
        ambient.setFade(f);
    }

    /** Sonido de fondo: "lluvia", "fogata", "olas", "ruido" o "" (ninguno). */
    void setAmbient(String kind, float volume) {
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString("ambient", kind).putFloat("ambient_vol", volume).apply();
        ambient.set(kind, volume);
    }

    void setStopAt(int i) { stopAt = i; }

    String getBookId() { return bookId; }
    String[] getChunks() { return chunks; }
    int getIndex() { return index; }
    boolean isPlaying() { return playing; }

    static void setSavedPosition(Context ctx, String bookId, int index) {
        ctx.getSharedPreferences(PREFS, MODE_PRIVATE).edit().putInt("pos_" + bookId, index).apply();
    }

    static int savedPosition(Context ctx, String bookId) {
        return ctx.getSharedPreferences(PREFS, MODE_PRIVATE).getInt("pos_" + bookId, -1);
    }

    // ───────────────────────── auxiliares ─────────────────────────

    private int clamp(int i) { return Math.max(0, Math.min(chunks.length - 1, i)); }

    private void savePosition() {
        if (bookId == null) return;
        SharedPreferences.Editor e = getSharedPreferences(PREFS, MODE_PRIVATE).edit();
        e.putInt("pos_" + bookId, index);
        e.putString("last_book", bookId);
        e.apply();
    }

    private void notifyState(boolean isPlaying, String reason) {
        if (listener != null) listener.onState(isPlaying, reason, null);
    }

    void setNeuralSteps(int steps) {
        neuralSteps = Math.max(2, Math.min(12, steps));
        if (playing && useNeural && !useFiles) speakFrom(index);
    }

    /** Lee una frase de muestra con la voz indicada, sin mover la lectura. */
    void preview(@Nullable String voice, String text) {
        if (playing) pauseInternal("user");
        generation++;
        if (voice != null && voice.startsWith(COLAB_PREFIX)) {
            if (ttsReady) tts.stop();
            neural.stop();
            SharedPreferences p = getSharedPreferences(PREFS, MODE_PRIVATE);
            remote.preview(text, p.getString("colab_url", ""), p.getString("colab_key", ""), rate);
            return;
        }
        remote.stop();
        if (voice != null && voice.startsWith(NEURAL_PREFIX)) {
            if (ttsReady) tts.stop();
            neural.preview(text, modelOf(voice), sidOf(voice), rate, neuralSteps);
            return;
        }
        neural.stop();
        if (!ttsReady) return;
        String saved = voiceName;
        boolean savedNeural = useNeural;
        boolean savedRemote = useRemote;
        parseVoice(voice);
        applyVoice();
        tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "muestra");
        // La voz de la lectura se vuelve a aplicar al dar play.
        voiceName = saved;
        useNeural = savedNeural;
        useRemote = savedRemote;
    }

    /** Dirección y clave del Colab que genera la voz en vivo. */
    void setColab(String url, String key, String voz) {
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString("colab_url", url).putString("colab_key", key)
                .putString("colab_voz", voz).apply();
        if (playing && useRemote) speakFrom(index);
    }

    private boolean requestFocus() {
        AudioAttributes attrs = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build();
        int result;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                    .setAudioAttributes(attrs)
                    .setWillPauseWhenDucked(true)
                    .setOnAudioFocusChangeListener(focusListener, main)
                    .build();
            result = audioManager.requestAudioFocus(focusRequest);
        } else {
            result = audioManager.requestAudioFocus(focusListener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN);
        }
        return result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
    }

    private void releaseFocus() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (focusRequest != null) audioManager.abandonAudioFocusRequest(focusRequest);
        } else {
            audioManager.abandonAudioFocus(focusListener);
        }
    }

    private void registerNoisy() {
        if (noisyRegistered) return;
        ContextCompat.registerReceiver(this, noisyReceiver,
                new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY), ContextCompat.RECEIVER_NOT_EXPORTED);
        noisyRegistered = true;
    }

    private void unregisterNoisy() {
        if (!noisyRegistered) return;
        try { unregisterReceiver(noisyReceiver); } catch (Exception ignored) { }
        noisyRegistered = false;
    }

    private void setupSession() {
        session = new MediaSessionCompat(this, "Audiolibro");
        session.setCallback(new MediaSessionCompat.Callback() {
            @Override public void onPlay() { play(); }
            @Override public void onPlayFromMediaId(String mediaId, Bundle extras) {
                if (mediaId != null && !mediaId.equals(bookId)) {
                    if (playing) pauseInternal("user");
                    if (!restore(mediaId)) return;
                    if (listener != null) listener.onProgress(bookId, index);
                }
                play();
            }
            @Override public void onPause() { pauseInternal("user"); }
            @Override public void onStop() { pauseInternal("user"); }
            @Override public void onSkipToNext() { seek(index + 1); }
            @Override public void onSkipToPrevious() { seek(index - 1); }
            @Override public void onFastForward() { seek(index + 5); }
            @Override public void onRewind() { seek(index - 5); }
        });
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        session.setSessionActivity(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "Lectura en curso", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("Controles del audiolibro que está sonando");
            ch.setShowBadge(false);
            getSystemService(NotificationManager.class).createNotificationChannel(ch);
        }
    }

    private PendingIntent action(String action, int code) {
        Intent i = new Intent(this, ReaderService.class).setAction(action);
        return PendingIntent.getService(this, code, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    void setNowPlaying(@Nullable android.graphics.Bitmap art, int[] starts, String[] titles) {
        this.art = art;
        this.sectionStarts = starts;
        this.sectionTitles = titles;
        lastSection = -2;
        lastWidget = null;
        if (bookId != null) {
            RecentBooks.saveArt(this, bookId, art);
            persist(lastAudioFiles, lastChunkFile, lastChunkStart);
        }
        updateSessionAndNotification();
    }

    // ───────────── libros recientes (widget y Android Auto) ─────────────

    @Nullable private String[] lastAudioFiles;
    @Nullable private int[] lastChunkFile;
    @Nullable private double[] lastChunkStart;
    @Nullable private String lastWidget;

    private void persist(@Nullable String[] audioFiles, @Nullable int[] chunkFile, @Nullable double[] chunkStart) {
        lastAudioFiles = audioFiles;
        lastChunkFile = chunkFile;
        lastChunkStart = chunkStart;
        if (bookId == null) return;
        try {
            JSONObject o = new JSONObject();
            o.put("bookId", bookId);
            o.put("title", title);
            o.put("chunks", RecentBooks.toJson(chunks));
            o.put("sectionStarts", RecentBooks.toJson(sectionStarts));
            o.put("sectionTitles", RecentBooks.toJson(sectionTitles));
            if (audioFiles != null && chunkFile != null && chunkStart != null) {
                o.put("audioFiles", RecentBooks.toJson(audioFiles));
                o.put("chunkFile", RecentBooks.toJson(chunkFile));
                o.put("chunkStart", RecentBooks.toJson(chunkStart));
            }
            RecentBooks.save(this, o);
        } catch (Exception e) {
            Log.w(TAG, "No se pudo guardar el libro reciente", e);
        }
    }

    /** Carga un libro guardado (con la app cerrada). Devuelve false si no está. */
    private boolean restore(String id) {
        JSONObject o = RecentBooks.load(this, id);
        if (o == null) return false;
        SharedPreferences p = getSharedPreferences(PREFS, MODE_PRIVATE);
        String[] c = RecentBooks.strings(o.optJSONArray("chunks"));
        if (c.length == 0) return false;
        String[] af = o.has("audioFiles") ? RecentBooks.strings(o.optJSONArray("audioFiles")) : null;
        int[] cf = o.has("chunkFile") ? RecentBooks.ints(o.optJSONArray("chunkFile")) : null;
        double[] cs = o.has("chunkStart") ? RecentBooks.doubles(o.optJSONArray("chunkStart")) : null;
        int pos = Math.max(0, savedPosition(this, id));
        load(id, o.optString("title", ""), c, pos, p.getFloat("rate", 1f), p.getString("voice", null), af, cf, cs);
        int[] starts = RecentBooks.ints(o.optJSONArray("sectionStarts"));
        String[] titles = RecentBooks.strings(o.optJSONArray("sectionTitles"));
        this.art = RecentBooks.art(this, id);
        this.sectionStarts = starts;
        this.sectionTitles = titles;
        lastSection = -2;
        lastWidget = null;
        persist(af, cf, cs); // load() lo guardó sin capítulos
        updateSessionAndNotification();
        return true;
    }

    private boolean restoreLast() {
        String last = getSharedPreferences(PREFS, MODE_PRIVATE).getString("last_book", null);
        return last != null && restore(last);
    }

    private void forceForeground() {
        try {
            int type = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK : 0;
            ServiceCompat.startForeground(this, NOTIFICATION_ID, buildNotification(), type);
            foreground = true;
            hasNotificationShown = true;
        } catch (Exception e) {
            Log.w(TAG, "No se pudo pasar a primer plano", e);
        }
    }

    private void dropForeground() {
        if (!foreground) return;
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_DETACH);
        foreground = false;
        updateSessionAndNotification();
    }

    private void updateWidget() {
        if (bookId == null) return;
        int pct = chunks.length > 0 ? Math.round(100f * index / Math.max(1, chunks.length - 1)) : 0;
        String chapter = sectionTitle();
        String key = bookId + "|" + title + "|" + chapter + "|" + pct + "|" + playing;
        if (key.equals(lastWidget)) return;
        lastWidget = key;
        try {
            ReaderWidget.publish(this, bookId, title, chapter, pct, playing);
        } catch (Exception e) {
            Log.w(TAG, "No se pudo actualizar el widget", e);
        }
    }

    @Override
    public BrowserRoot onGetRoot(String clientPackageName, int clientUid, @Nullable Bundle rootHints) {
        return new BrowserRoot(ROOT, null);
    }

    @Override
    public void onLoadChildren(String parentId, Result<List<MediaBrowserCompat.MediaItem>> result) {
        if (!ROOT.equals(parentId)) {
            result.sendResult(new ArrayList<>());
            return;
        }
        // Leer los libros del disco puede tardar: se hace fuera del hilo principal.
        result.detach();
        final String current = bookId;
        final boolean isPlaying = playing;
        new Thread(() -> {
            List<MediaBrowserCompat.MediaItem> items = new ArrayList<>();
            for (RecentBooks.Entry e : RecentBooks.list(this)) {
                MediaDescriptionCompat.Builder d = new MediaDescriptionCompat.Builder()
                        .setMediaId(e.id)
                        .setTitle(e.title);
                int pos = savedPosition(this, e.id);
                d.setSubtitle(e.id.equals(current) ? (isPlaying ? "Sonando" : "En pausa") : pos > 0 ? "Empezado" : "Sin empezar");
                android.graphics.Bitmap a = RecentBooks.art(this, e.id);
                if (a != null) d.setIconBitmap(android.graphics.Bitmap.createScaledBitmap(a, 256, 256, true));
                items.add(new MediaBrowserCompat.MediaItem(d.build(), MediaBrowserCompat.MediaItem.FLAG_PLAYABLE));
            }
            main.post(() -> result.sendResult(items));
        }, "auto-libros").start();
    }

    /** Título del capítulo donde va la lectura (o vacío si el libro no trae capítulos). */
    private int sectionIndex() {
        int found = -1;
        for (int i = 0; i < sectionStarts.length; i++) {
            if (sectionStarts[i] <= index) found = i; else break;
        }
        return found;
    }

    private String sectionTitle() {
        int s = sectionIndex();
        return s >= 0 && s < sectionTitles.length ? sectionTitles[s] : "";
    }

    private Notification buildNotification() {
        int pct = chunks.length > 0 ? Math.round(100f * index / Math.max(1, chunks.length - 1)) : 0;
        String chapter = sectionTitle();
        String progress = chapter.isEmpty() ? (chunks.length > 0 ? pct + "% leído" : "") : chapter;
        NotificationCompat.Builder b = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_book)
                .setContentTitle(title.isEmpty() ? "Audiolibro" : title)
                .setContentText(progress)
                .setSubText(chunks.length > 0 ? pct + "%" : null)
                .setLargeIcon(art)
                .setContentIntent(session.getController().getSessionActivity())
                .setDeleteIntent(action(ACTION_STOP, 5))
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setOngoing(playing)
                .addAction(android.R.drawable.ic_media_previous, "Anterior", action(ACTION_PREV, 1))
                .addAction(playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
                        playing ? "Pausar" : "Leer",
                        action(playing ? ACTION_PAUSE : ACTION_PLAY, 2))
                .addAction(android.R.drawable.ic_media_next, "Siguiente", action(ACTION_NEXT, 3))
                .setStyle(new androidx.media.app.NotificationCompat.MediaStyle()
                        .setMediaSession(session.getSessionToken())
                        .setShowActionsInCompactView(0, 1, 2)
                        .setShowCancelButton(true)
                        .setCancelButtonIntent(action(ACTION_STOP, 4)));
        return b.build();
    }

    private void updateSessionAndNotification() {
        long actions = PlaybackStateCompat.ACTION_PLAY | PlaybackStateCompat.ACTION_PAUSE
                | PlaybackStateCompat.ACTION_PLAY_PAUSE | PlaybackStateCompat.ACTION_SKIP_TO_NEXT
                | PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS | PlaybackStateCompat.ACTION_FAST_FORWARD
                | PlaybackStateCompat.ACTION_REWIND | PlaybackStateCompat.ACTION_STOP
                | PlaybackStateCompat.ACTION_PLAY_FROM_MEDIA_ID;
        session.setPlaybackState(new PlaybackStateCompat.Builder()
                .setActions(actions)
                .setState(playing ? PlaybackStateCompat.STATE_PLAYING : PlaybackStateCompat.STATE_PAUSED,
                        PlaybackStateCompat.PLAYBACK_POSITION_UNKNOWN, playing ? rate : 0f)
                .build());
        int sec = sectionIndex();
        if (sec != lastSection) {
            // Los metadatos (con la portada) solo cambian al cambiar de capítulo.
            lastSection = sec;
            String chapter = sectionTitle();
            MediaMetadataCompat.Builder md = new MediaMetadataCompat.Builder()
                    .putString(MediaMetadataCompat.METADATA_KEY_TITLE, title)
                    .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, chapter.isEmpty() ? "Audiolibro" : chapter)
                    .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, title);
            if (art != null) {
                md.putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, art);
                md.putBitmap(MediaMetadataCompat.METADATA_KEY_DISPLAY_ICON, art);
            }
            session.setMetadata(md.build());
        }

        if (bookId == null) return;
        updateWidget();
        if (!playing && !foreground && !hasNotificationShown) return;
        try {
            NotificationManager nm = getSystemService(NotificationManager.class);
            nm.notify(NOTIFICATION_ID, buildNotification());
            hasNotificationShown = true;
        } catch (SecurityException e) {
            // Sin permiso de notificaciones: se sigue leyendo igual.
        }
    }

    private boolean hasNotificationShown = false;

    private void removeNotification() {
        getSystemService(NotificationManager.class).cancel(NOTIFICATION_ID);
        hasNotificationShown = false;
    }

    private void startForegroundCompat() {
        if (foreground) return;
        try {
            ContextCompat.startForegroundService(this, new Intent(this, ReaderService.class));
            int type = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK : 0;
            ServiceCompat.startForeground(this, NOTIFICATION_ID, buildNotification(), type);
            foreground = true;
            hasNotificationShown = true;
        } catch (Exception e) {
            // Android puede negarlo si la app está en segundo plano; la lectura sigue.
            Log.w(TAG, "No se pudo pasar a primer plano", e);
        }
    }
}
