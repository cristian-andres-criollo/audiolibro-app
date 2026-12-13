package com.criollo.audiolibro;

import android.Manifest;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.os.IBinder;
import android.speech.tts.TextToSpeech;
import android.speech.tts.Voice;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;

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
        ctx.bindService(new Intent(ctx, ReaderService.class), connection, Context.BIND_AUTO_CREATE);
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

    @PluginMethod
    public void getNeuralStatus(PluginCall call) {
        JSObject r = new JSObject();
        r.put("model", VoiceModels.SUPERTONIC);
        r.put("installed", VoiceModels.isInstalled(getContext(), VoiceModels.SUPERTONIC));
        r.put("downloading", downloading);
        r.put("sizeBytes", VoiceModels.SUPERTONIC_BYTES);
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
        withService(call, s -> {
            s.load(bookId, title, chunks, index, rate, voice);
            call.resolve();
        });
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
        withService(call, s -> { s.setSleepTimer(minutes != null ? minutes : 0); call.resolve(); });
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
