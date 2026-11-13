package app.echolink;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.res.AssetManager;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;

/** Node can't read from inside the APK, so the engine files are copied to app storage once per app version. */
final class AssetInstaller {
    private static final String ASSET_ROOT = "nodejs-project";

    private AssetInstaller() {}

    static File install(Context ctx) throws IOException {
        File target = new File(ctx.getFilesDir(), ASSET_ROOT);
        SharedPreferences prefs = ctx.getSharedPreferences("echolink", Context.MODE_PRIVATE);
        long stamp;
        try {
            PackageInfo info = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            stamp = info.lastUpdateTime;
        } catch (Exception e) {
            stamp = System.currentTimeMillis();
        }
        boolean current = prefs.getLong("assetsStamp", -1) == stamp && new File(target, "echolink.mjs").isFile();
        if (current) return target;
        deleteRecursive(target);
        copyDir(ctx.getAssets(), ASSET_ROOT, target);
        prefs.edit().putLong("assetsStamp", stamp).apply();
        return target;
    }

    private static void copyDir(AssetManager am, String path, File dest) throws IOException {
        String[] children = am.list(path);
        if (children == null || children.length == 0) {
            copyFile(am, path, dest);
            return;
        }
        if (!dest.isDirectory() && !dest.mkdirs()) throw new IOException("Cannot create " + dest);
        for (String child : children) copyDir(am, path + "/" + child, new File(dest, child));
    }

    private static void copyFile(AssetManager am, String path, File dest) throws IOException {
        File parent = dest.getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) throw new IOException("Cannot create " + parent);
        try (InputStream in = am.open(path); OutputStream out = new FileOutputStream(dest)) {
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        }
    }

    private static void deleteRecursive(File f) {
        if (!f.exists()) return;
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) deleteRecursive(k);
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }
}
