package com.criollo.audiolibro;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Copia de los últimos libros abiertos (texto, voz, audios, capítulos y portada) dentro del celular,
 * para seguir leyendo desde el widget o Android Auto aunque la app esté cerrada.
 */
final class RecentBooks {
    private static final String TAG = "RecentBooks";
    private static final int KEEP = 8;
    private static final ExecutorService IO = Executors.newSingleThreadExecutor();

    private RecentBooks() { }

    static final class Entry {
        final String id;
        final String title;
        final long modified;

        Entry(String id, String title, long modified) {
            this.id = id;
            this.title = title;
            this.modified = modified;
        }
    }

    private static File dir(Context ctx) {
        File d = new File(ctx.getFilesDir(), "recientes");
        if (!d.isDirectory() && !d.mkdirs()) Log.w(TAG, "No se pudo crear " + d);
        return d;
    }

    private static String safe(String id) {
        return id.replaceAll("[^A-Za-z0-9_-]", "_");
    }

    static void save(Context ctx, JSONObject book) {
        final Context app = ctx.getApplicationContext();
        IO.execute(() -> {
            try {
                String id = book.getString("bookId");
                File tmp = new File(dir(app), safe(id) + ".json.tmp");
                try (FileOutputStream o = new FileOutputStream(tmp)) {
                    o.write(book.toString().getBytes(StandardCharsets.UTF_8));
                }
                File out = new File(dir(app), safe(id) + ".json");
                if (!tmp.renameTo(out)) Log.w(TAG, "No se pudo guardar " + out);
                try (FileOutputStream o = new FileOutputStream(new File(dir(app), safe(id) + ".title"))) {
                    o.write(book.optString("title", "Libro").getBytes(StandardCharsets.UTF_8));
                }
                trim(app);
            } catch (Exception e) {
                Log.w(TAG, "No se pudo guardar el libro", e);
            }
        });
    }

    /** Marca el libro como el más reciente sin reescribirlo. */
    static void touch(Context ctx, String id) {
        final Context app = ctx.getApplicationContext();
        IO.execute(() -> {
            File f = new File(dir(app), safe(id) + ".json");
            if (f.isFile() && !f.setLastModified(System.currentTimeMillis())) Log.w(TAG, "touch");
        });
    }

    static void saveArt(Context ctx, String id, Bitmap art) {
        if (art == null) return;
        final Context app = ctx.getApplicationContext();
        IO.execute(() -> {
            try (FileOutputStream o = new FileOutputStream(new File(dir(app), safe(id) + ".png"))) {
                art.compress(Bitmap.CompressFormat.PNG, 100, o);
            } catch (Exception e) {
                Log.w(TAG, "No se pudo guardar la portada", e);
            }
        });
    }

    static Bitmap art(Context ctx, String id) {
        File f = new File(dir(ctx), safe(id) + ".png");
        return f.isFile() ? BitmapFactory.decodeFile(f.getAbsolutePath()) : null;
    }

    static JSONObject load(Context ctx, String id) {
        File f = new File(dir(ctx), safe(id) + ".json");
        if (!f.isFile()) return null;
        try (InputStream in = new FileInputStream(f)) {
            byte[] buf = new byte[(int) f.length()];
            int off = 0;
            while (off < buf.length) {
                int n = in.read(buf, off, buf.length - off);
                if (n < 0) break;
                off += n;
            }
            return new JSONObject(new String(buf, 0, off, StandardCharsets.UTF_8));
        } catch (Exception e) {
            Log.w(TAG, "No se pudo leer " + f, e);
            return null;
        }
    }

    /** Del más reciente al más viejo. Solo lee el título (está al principio del archivo). */
    static List<Entry> list(Context ctx) {
        File[] files = dir(ctx).listFiles((d, name) -> name.endsWith(".json"));
        List<Entry> out = new ArrayList<>();
        if (files == null) return out;
        Arrays.sort(files, (a, b) -> Long.compare(b.lastModified(), a.lastModified()));
        for (File f : files) {
            String base = f.getName().substring(0, f.getName().length() - 5);
            File t = new File(dir(ctx), base + ".title");
            String title = null;
            String id = null;
            if (t.isFile()) {
                try (InputStream in = new FileInputStream(t)) {
                    byte[] b = new byte[(int) Math.min(t.length(), 4096)];
                    int n = in.read(b);
                    title = new String(b, 0, Math.max(0, n), StandardCharsets.UTF_8);
                    id = base;
                } catch (Exception ignored) { }
            }
            if (title == null) {
                JSONObject o = load(ctx, base);
                if (o == null) continue;
                title = o.optString("title", "Libro");
                id = o.optString("bookId");
            }
            out.add(new Entry(id, title, f.lastModified()));
        }
        return out;
    }

    private static void trim(Context ctx) {
        File[] files = dir(ctx).listFiles((d, name) -> name.endsWith(".json"));
        if (files == null || files.length <= KEEP) return;
        Arrays.sort(files, (a, b) -> Long.compare(b.lastModified(), a.lastModified()));
        for (int i = KEEP; i < files.length; i++) {
            String base = files[i].getName().substring(0, files[i].getName().length() - 5);
            if (!files[i].delete()) Log.w(TAG, "No se pudo borrar " + files[i]);
            for (String ext : new String[] { ".png", ".title" }) {
                File extra = new File(dir(ctx), base + ext);
                if (extra.isFile() && !extra.delete()) Log.w(TAG, "No se pudo borrar " + extra);
            }
        }
    }

    static void delete(Context ctx, String id) {
        final Context app = ctx.getApplicationContext();
        IO.execute(() -> {
            File j = new File(dir(app), safe(id) + ".json");
            File p = new File(dir(app), safe(id) + ".png");
            if (j.isFile() && !j.delete()) Log.w(TAG, "delete");
            if (p.isFile() && !p.delete()) Log.w(TAG, "delete");
            File t = new File(dir(app), safe(id) + ".title");
            if (t.isFile() && !t.delete()) Log.w(TAG, "delete");
        });
    }

    static JSONArray toJson(String[] a) {
        JSONArray o = new JSONArray();
        for (String s : a) o.put(s);
        return o;
    }

    static JSONArray toJson(int[] a) {
        JSONArray o = new JSONArray();
        for (int s : a) o.put(s);
        return o;
    }

    static JSONArray toJson(double[] a) {
        JSONArray o = new JSONArray();
        try {
            for (double s : a) o.put(s);
        } catch (Exception ignored) { }
        return o;
    }

    static String[] strings(JSONArray a) {
        if (a == null) return new String[0];
        String[] o = new String[a.length()];
        for (int i = 0; i < o.length; i++) o[i] = a.optString(i, "");
        return o;
    }

    static int[] ints(JSONArray a) {
        if (a == null) return new int[0];
        int[] o = new int[a.length()];
        for (int i = 0; i < o.length; i++) o[i] = a.optInt(i, 0);
        return o;
    }

    static double[] doubles(JSONArray a) {
        if (a == null) return new double[0];
        double[] o = new double[a.length()];
        for (int i = 0; i < o.length; i++) o[i] = a.optDouble(i, 0);
        return o;
    }
}
