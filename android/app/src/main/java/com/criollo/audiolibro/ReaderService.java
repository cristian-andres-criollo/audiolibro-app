package com.criollo.audiolibro;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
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
import android.support.v4.media.MediaMetadataCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;
import android.util.Log;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;

import java.util.Locale;
import java.util.Set;

/**
 * Servicio en primer plano que lee el libro con el motor de voz de Android.
 * No depende del WebView: sigue leyendo con la pantalla apagada o la app en
 * segundo plano, y responde a los controles de la notificación, la pantalla
 * de bloqueo y los audífonos (MediaSession).
 */
public class ReaderService extends Service implements TextToSpeech.OnInitListener {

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
        // El reproductor de archivos llama en el hilo principal: sin post, para no desordenar inicio y fin.
        files = new FilePlayer(this, new NeuralSpeaker.Callbacks() {
            @Override public void onStart(String tag, int index) { onUtteranceStart(tag + SEP + index); }
            @Override public void onDone(String tag, int index) { onUtteranceDone(tag + SEP + index); }
            @Override public void onBuffering(boolean b) { }
            @Override public void onError(String message) { callbacks.onError(message); }
        });
    }

    @Override
    public IBinder onBind(Intent intent) { return binder; }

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
                case ACTION_PAUSE: pauseInternal("user"); break;
                case ACTION_NEXT: seek(index + 1); break;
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
                if (playing && !useNeural) speakFrom(index);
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
            files.start(start, rate, String.valueOf(generation));
            return;
        }
        files.stop();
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
        if (!useNeural && !useFiles) enqueueAhead(false);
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
        parseVoice(voice);
        this.stopAt = -1;
        main.removeCallbacks(sleepRunnable);
        applyVoice();
        savePosition();
        updateSessionAndNotification();
    }

    void play() {
        if (chunks.length == 0) return;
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
        files.stop();
        if (wakeLock.isHeld()) wakeLock.release();
        unregisterNoisy();
        if (!"focus".equals(reason) || !resumeOnFocusGain) releaseFocus();
        main.removeCallbacks(sleepRunnable);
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
        applyVoice();
        if (useFiles) { files.setRate(r); return; }
        if (playing) speakFrom(index);
    }

    void setVoice(@Nullable String voice) {
        if (useFiles) return; // el audiolibro grabado ya tiene su voz
        parseVoice(voice);
        applyVoice();
        if (playing) speakFrom(index);
    }

    void setSleepTimer(double minutes) {
        main.removeCallbacks(sleepRunnable);
        if (minutes > 0) main.postDelayed(sleepRunnable, (long) (minutes * 60_000));
    }

    void setStopAt(int i) { stopAt = i; }

    String getBookId() { return bookId; }
    int getIndex() { return index; }
    boolean isPlaying() { return playing; }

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
        if (voice != null && voice.startsWith(NEURAL_PREFIX)) {
            if (ttsReady) tts.stop();
            neural.preview(text, modelOf(voice), sidOf(voice), rate, neuralSteps);
            return;
        }
        neural.stop();
        if (!ttsReady) return;
        String saved = voiceName;
        boolean savedNeural = useNeural;
        parseVoice(voice);
        applyVoice();
        tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "muestra");
        // La voz de la lectura se vuelve a aplicar al dar play.
        voiceName = saved;
        useNeural = savedNeural;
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
        updateSessionAndNotification();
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
                | PlaybackStateCompat.ACTION_REWIND | PlaybackStateCompat.ACTION_STOP;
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
