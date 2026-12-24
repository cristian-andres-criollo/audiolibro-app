package com.criollo.audiolibro;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.widget.RemoteViews;

/** Widget de la pantalla de inicio: portada, título, capítulo y controles del libro actual. */
public class ReaderWidget extends AppWidgetProvider {

    static final String PREFS = "widget";

    @Override
    public void onUpdate(Context ctx, AppWidgetManager mgr, int[] ids) {
        render(ctx, mgr, ids);
    }

    /** Guarda lo que muestra el widget y lo redibuja. Lo llama el servicio de lectura. */
    static void publish(Context ctx, String bookId, String title, String chapter, int pct, boolean playing) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putString("book", bookId)
                .putString("title", title)
                .putString("chapter", chapter)
                .putInt("pct", pct)
                .putBoolean("playing", playing)
                .apply();
        AppWidgetManager mgr = AppWidgetManager.getInstance(ctx);
        int[] ids = mgr.getAppWidgetIds(new ComponentName(ctx, ReaderWidget.class));
        if (ids.length > 0) render(ctx, mgr, ids);
    }

    private static void render(Context ctx, AppWidgetManager mgr, int[] ids) {
        SharedPreferences p = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String book = p.getString("book", null);
        String title = p.getString("title", "");
        String chapter = p.getString("chapter", "");
        int pct = p.getInt("pct", 0);
        boolean playing = p.getBoolean("playing", false);

        RemoteViews v = new RemoteViews(ctx.getPackageName(), R.layout.widget_reader);
        if (book == null) {
            v.setTextViewText(R.id.w_title, "Audiolibro");
            v.setTextViewText(R.id.w_sub, "Abre un libro para escucharlo desde aquí");
            v.setProgressBar(R.id.w_progress, 100, 0, false);
            v.setImageViewResource(R.id.w_cover, R.mipmap.ic_launcher);
        } else {
            v.setTextViewText(R.id.w_title, title.isEmpty() ? "Audiolibro" : title);
            v.setTextViewText(R.id.w_sub, chapter.isEmpty() ? pct + "% escuchado" : chapter + " · " + pct + "%");
            v.setProgressBar(R.id.w_progress, 100, pct, false);
            Bitmap art = RecentBooks.art(ctx, book);
            if (art != null) v.setImageViewBitmap(R.id.w_cover, Bitmap.createScaledBitmap(art, 192, 192, true));
            else v.setImageViewResource(R.id.w_cover, R.mipmap.ic_launcher);
        }
        v.setImageViewResource(R.id.w_play, playing ? R.drawable.ic_w_pause : R.drawable.ic_w_play);
        v.setContentDescription(R.id.w_play, playing ? "Pausar" : "Escuchar");

        Intent open = new Intent(ctx, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        v.setOnClickPendingIntent(R.id.w_root, PendingIntent.getActivity(ctx, 20, open,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
        if (book == null) {
            v.setOnClickPendingIntent(R.id.w_play, PendingIntent.getActivity(ctx, 21, open,
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
        } else {
            v.setOnClickPendingIntent(R.id.w_play, service(ctx, ReaderService.ACTION_TOGGLE, 22));
        }
        v.setOnClickPendingIntent(R.id.w_back, service(ctx, ReaderService.ACTION_BACK, 23));
        v.setOnClickPendingIntent(R.id.w_fwd, service(ctx, ReaderService.ACTION_NEXT, 24));
        for (int id : ids) mgr.updateAppWidget(id, v);
    }

    private static PendingIntent service(Context ctx, String action, int code) {
        Intent i = new Intent(ctx, ReaderService.class).setAction(action);
        // Los toques en un widget pueden iniciar el servicio en primer plano aunque la app esté cerrada.
        return PendingIntent.getForegroundService(ctx, code, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }
}
