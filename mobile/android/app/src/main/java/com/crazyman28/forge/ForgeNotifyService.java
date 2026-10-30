package com.crazyman28.forge;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.net.Uri;
import android.os.Build;
import android.os.IBinder;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.ServiceCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * Background delivery of "Claude has a question" notifications without Firebase: a small
 * foreground service long-polls the paired PC's GET /notify endpoint over Tailscale (the same
 * private, WireGuard-encrypted path the app already uses), authenticated with this phone's
 * device token. Nothing leaves the tailnet. Shows a low-priority ongoing notification while
 * it runs, as Android requires for background connections.
 */
public class ForgeNotifyService extends Service {
    public static final String PREFS = "forge_notify";
    public static final String CHANNEL_INPUT = "forge_input";
    public static final String CHANNEL_CONNECTION = "forge_connection";
    private static final int ONGOING_ID = 4711;

    static volatile boolean running = false;
    static volatile String lastError = null;
    static volatile long lastPollAt = 0;

    private Thread worker;
    private volatile boolean stopping = false;

    public static void start(Context ctx) {
        Intent i = new Intent(ctx, ForgeNotifyService.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i);
        else ctx.startService(i);
    }

    public static boolean configured(Context ctx) {
        SharedPreferences p = ctx.getSharedPreferences(PREFS, MODE_PRIVATE);
        return p.getString("base", null) != null && p.getString("token", null) != null;
    }

    public static void createChannels(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        NotificationChannel input = new NotificationChannel(CHANNEL_INPUT, "Input required", NotificationManager.IMPORTANCE_HIGH);
        input.setDescription("Claude needs your answer to continue");
        nm.createNotificationChannel(input);
        NotificationChannel conn = new NotificationChannel(CHANNEL_CONNECTION, "Background connection", NotificationManager.IMPORTANCE_MIN);
        conn.setDescription("Keeps Forge connected to your PC so questions reach you");
        conn.setShowBadge(false);
        nm.createNotificationChannel(conn);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createChannels(this);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        Notification ongoing = new NotificationCompat.Builder(this, CHANNEL_CONNECTION)
                .setSmallIcon(R.drawable.ic_stat_forge)
                .setContentTitle("Forge")
                .setContentText("Listening for questions from your PC")
                .setOngoing(true)
                .setPriority(NotificationCompat.PRIORITY_MIN)
                .setContentIntent(openApp(null, null, 0))
                .build();
        int type = Build.VERSION.SDK_INT >= 34 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING : 0;
        try {
            ServiceCompat.startForeground(this, ONGOING_ID, ongoing, type);
        } catch (RuntimeException e) {
            // e.g. the system refused a background start: give up quietly, the app polls when opened
            lastError = "Android did not allow the background connection: " + e.getMessage();
            stopSelf();
            return START_NOT_STICKY;
        }
        if (worker == null || !worker.isAlive()) {
            stopping = false;
            worker = new Thread(this::loop, "forge-notify");
            worker.start();
        }
        running = true;
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        stopping = true;
        running = false;
        if (worker != null) worker.interrupt();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void loop() {
        long backoff = 3000;
        while (!stopping) {
            SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
            String base = prefs.getString("base", null);
            String token = prefs.getString("token", null);
            if (base == null || token == null) {
                stopSelf();
                return;
            }
            long since = prefs.getLong("seq", 0);
            HttpURLConnection c = null;
            try {
                URL url = new URL(base + "/notify?since=" + since + "&wait=25");
                c = (HttpURLConnection) url.openConnection();
                c.setConnectTimeout(10000);
                c.setReadTimeout(45000);
                c.setRequestProperty("Authorization", "Bearer " + token);
                int code = c.getResponseCode();
                lastPollAt = System.currentTimeMillis();
                if (code == 401) {
                    // this phone was removed on the PC: forget the credentials and stop
                    prefs.edit().clear().apply();
                    lastError = "This phone was removed in Forge on the PC.";
                    stopSelf();
                    return;
                }
                if (code != 200) throw new java.io.IOException("HTTP " + code);
                StringBuilder sb = new StringBuilder();
                try (BufferedReader r = new BufferedReader(new InputStreamReader(c.getInputStream(), StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = r.readLine()) != null && sb.length() < 512 * 1024) sb.append(line);
                }
                JSONObject body = new JSONObject(sb.toString());
                JSONArray items = body.optJSONArray("items");
                long seq = since;
                if (items != null) {
                    for (int i = 0; i < items.length(); i++) {
                        JSONObject it = items.getJSONObject(i);
                        handle(it);
                        seq = Math.max(seq, it.optLong("seq", seq));
                    }
                }
                // a restarted PC starts counting again: follow it instead of waiting forever
                long serverSeq = body.optLong("seq", seq);
                if (serverSeq < since) seq = serverSeq;
                prefs.edit().putLong("seq", seq).apply();
                lastError = null;
                backoff = 3000;
            } catch (InterruptedException e) {
                return;
            } catch (Exception e) {
                lastError = "Cannot reach your PC right now (" + e.getClass().getSimpleName() + "). Retrying.";
                try {
                    Thread.sleep(backoff);
                } catch (InterruptedException ie) {
                    return;
                }
                backoff = Math.min(backoff * 2, 60000);
            } finally {
                if (c != null) c.disconnect();
            }
        }
    }

    private void handle(JSONObject it) throws InterruptedException {
        if (Thread.interrupted()) throw new InterruptedException();
        String kind = it.optString("kind");
        String sessionId = it.optString("sessionId");
        String refId = it.optString("refId");
        int id = ("forge:" + refId).hashCode();
        NotificationManagerCompat nm = NotificationManagerCompat.from(this);
        if ("question_resolved".equals(kind) || "approval_resolved".equals(kind)) {
            nm.cancel(id);
            return;
        }
        if (!"question".equals(kind) && !"approval".equals(kind)) return;
        Notification n = new NotificationCompat.Builder(this, CHANNEL_INPUT)
                .setSmallIcon(R.drawable.ic_stat_forge)
                .setContentTitle(it.optString("title", "Forge — Input required"))
                .setContentText(it.optString("body", "Claude needs your input."))
                .setStyle(new NotificationCompat.BigTextStyle().bigText(it.optString("body", "")))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setAutoCancel(true)
                .setOnlyAlertOnce(true)
                .setContentIntent(openApp(sessionId, refId, id))
                .build();
        try {
            nm.notify(id, n);
        } catch (SecurityException e) {
            lastError = "Notifications are turned off for Forge.";
        }
    }

    /** Tapping opens Forge straight at the session (and its pending question card). */
    private PendingIntent openApp(String sessionId, String questionId, int requestCode) {
        Intent i;
        if (sessionId != null && !sessionId.isEmpty()) {
            Uri uri = new Uri.Builder().scheme("forge").authority("question").appendQueryParameter("s", sessionId).appendQueryParameter("q", questionId == null ? "" : questionId).build();
            i = new Intent(Intent.ACTION_VIEW, uri, this, MainActivity.class);
        } else {
            i = new Intent(this, MainActivity.class);
        }
        i.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(this, requestCode, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }
}
