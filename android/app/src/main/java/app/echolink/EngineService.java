package app.echolink;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.Process;
import android.text.TextUtils;
import android.util.Log;

import java.io.File;

/**
 * Foreground service that owns the EchoLink engine. Keeps the room running (and the Wi-Fi radio
 * awake) when the screen is off or the app is in the background.
 */
public class EngineService extends Service {
    static final String ACTION_START = "app.echolink.START";
    static final String ACTION_STOP = "app.echolink.STOP";
    static final int PORT = 7350;
    private static final String CHANNEL = "room";
    private static final String TAG = "EchoLink";

    enum State { IDLE, STARTING, RUNNING, FAILED }

    static volatile State state = State.IDLE;
    static volatile String error = null;

    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private Thread ipThread;

    static void start(Context ctx) {
        Intent i = new Intent(ctx, EngineService.class).setAction(ACTION_START);
        if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i);
        else ctx.startService(i);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopRoom();
            return START_NOT_STICKY;
        }
        goForeground();
        acquireLocks();
        startEngineOnce();
        return START_STICKY;
    }

    private void goForeground() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, getString(R.string.channel_name), NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);
        PendingIntent open = PendingIntent.getActivity(this, 0,
                new Intent(this, MainActivity.class).setAction(MainActivity.ACTION_OPEN_HOST).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), piFlags);
        PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, EngineService.class).setAction(ACTION_STOP), piFlags);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
        b.setSmallIcon(R.drawable.ic_stat_echolink)
                .setContentTitle(getString(R.string.notif_title))
                .setContentText(getString(R.string.notif_text))
                .setContentIntent(open)
                .setOngoing(true)
                .setColor(0xFF2F7BFF)
                .addAction(new Notification.Action.Builder(null, getString(R.string.notif_stop), stop).build());
        Notification n = b.build();
        if (Build.VERSION.SDK_INT >= 29) startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        else startForeground(1, n);
    }

    private void acquireLocks() {
        if (wakeLock == null) {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "EchoLink:engine");
            wakeLock.setReferenceCounted(false);
            wakeLock.acquire();
        }
        if (wifiLock == null) {
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null) {
                @SuppressWarnings("deprecation")
                int mode = Build.VERSION.SDK_INT >= 29 ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY : WifiManager.WIFI_MODE_FULL_HIGH_PERF;
                wifiLock = wm.createWifiLock(mode, "EchoLink:wifi");
                wifiLock.setReferenceCounted(false);
                wifiLock.acquire();
            }
        }
    }

    private synchronized void startEngineOnce() {
        if (state == State.STARTING || state == State.RUNNING) return;
        if (state == State.FAILED) return; // Node can only start once per process; user must reopen the app.
        state = State.STARTING;
        error = null;
        final File ipFile = new File(getFilesDir(), "lan-ips.txt");
        startIpWriter(ipFile);
        Thread node = new Thread(null, () -> {
            try {
                File project = AssetInstaller.install(getApplicationContext());
                File data = new File(getFilesDir(), "echolink-data");
                //noinspection ResultOfMethodCallIgnored
                data.mkdirs();
                state = State.RUNNING;
                int code = NodeBridge.startNodeWithArguments(new String[]{
                        "node",
                        new File(project, "echolink.mjs").getAbsolutePath(),
                        "--port", String.valueOf(PORT),
                        "--data", data.getAbsolutePath(),
                        "--ip-file", ipFile.getAbsolutePath(),
                        "--embedded",
                });
                error = "The EchoLink engine stopped (code " + code + "). Close and reopen the app.";
            } catch (Throwable t) {
                Log.e(TAG, "engine failed", t);
                error = "The EchoLink engine couldn't start: " + t.getMessage();
            }
            state = State.FAILED;
        }, "echolink-node", 8L * 1024 * 1024);
        node.start();
    }

    /** Keeps the engine's list of join addresses current (hotspot can be switched on later). */
    private void startIpWriter(File ipFile) {
        if (ipThread != null) return;
        ipThread = new Thread(() -> {
            String last = null;
            while (!Thread.currentThread().isInterrupted()) {
                String now = TextUtils.join("\n", LanAddresses.list());
                if (!now.equals(last) && LanAddresses.write(ipFile, now)) last = now;
                try {
                    Thread.sleep(3000);
                } catch (InterruptedException e) {
                    return;
                }
            }
        }, "echolink-ips");
        ipThread.setDaemon(true);
        ipThread.start();
    }

    private void stopRoom() {
        if (ipThread != null) ipThread.interrupt();
        if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE);
        else stopForeground(true);
        stopSelf();
        // The embedded Node runtime can't be shut down and restarted in-process; end the process.
        MainActivity.finishAllAndExit();
        Process.killProcess(Process.myPid());
    }

    @Override
    public void onDestroy() {
        if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
