package dev.messenger.prototype.calls;

import android.app.*;
import dev.messenger.prototype.R;
import android.content.*;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.os.*;
import com.facebook.react.bridge.Promise;
import java.lang.ref.WeakReference;

/** Only started after an explicit answer, never by push or while merely ringing. */
public final class LastCallAudioService extends Service {
  private static Promise pending;
  private static String pendingId;
  private static String runningId;
  private static boolean runningActive;
  private static Runnable runningDeadline;
  private static final Handler handler = new Handler(Looper.getMainLooper());
  private static WeakReference<LastCallAudioService> running = new WeakReference<>(null);
  private String boundId;
  static synchronized void begin(Context context, String id, boolean video, Promise promise) {
    if (pending != null) { promise.reject("CALL_BUSY", "Audio service is starting"); return; }
    LastCallCallUiService.Entry entry = LastCallCallUiService.current();
    boolean incoming = id != null && id.contains("-");
    if (incoming && (entry == null || !id.equals(entry.uuid) || entry.expiresAt <= System.currentTimeMillis())) { promise.reject("CALL_EXPIRED", "Incoming call is no longer current"); return; }
    pending = promise; pendingId = id;
    try {
      Intent intent = new Intent(context, LastCallAudioService.class).putExtra("callId", id).putExtra("video", video).putExtra("deadline", incoming ? entry.expiresAt : 0L);
      if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent); else context.startService(intent);
      new Handler(Looper.getMainLooper()).postDelayed(() -> { synchronized (LastCallAudioService.class) {
        if (id.equals(pendingId) && pending != null) { end(context, id); }
      } }, 5000);
    } catch (Exception error) { pending = null; pendingId = null; promise.reject("CALL_FGS_DENIED", "Android did not allow call microphone service"); }
  }
  static synchronized void end(Context context, String id) {
    boolean stop = id.equals(runningId) || id.equals(pendingId);
    if (id.equals(pendingId)) { if (pending != null) pending.reject("CALL_CANCELLED", "Call ended or audio service timed out"); pending = null; pendingId = null; }
    if (id.equals(runningId)) { runningId = null; runningActive = false; if (runningDeadline != null) handler.removeCallbacks(runningDeadline); runningDeadline = null; }
    if (stop) { LastCallRingback.stop(id); LastCallAudioRoutes.end(id); LastCallLockScreen.end(id); context.stopService(new Intent(context, LastCallAudioService.class)); }
  }
  static synchronized void endPending(Context context, String id) {
    if (!runningActive || !id.equals(runningId)) end(context, id);
  }
  /** Only core's actual active-session observation removes the original pending-answer deadline. */
  static void activate(Context context, String id) {
    synchronized (LastCallAudioService.class) {
      if (!id.equals(runningId)) return;
      runningActive = true;
      if (runningDeadline != null) handler.removeCallbacks(runningDeadline); runningDeadline = null;
    }
    LastCallHostLease.activate(id);
    LastCallCallUiService.handOff(id);
    LastCallCallUiService.stop(context, id);
  }
  private static boolean allowed(Context context, String permission) { return context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED; }
  /** Only what is allowed: Android refuses the whole service for a microphone or camera type without access. */
  private static int types(Context context, boolean video) {
    return ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL
      | (allowed(context, "android.permission.RECORD_AUDIO") ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE : 0)
      | (video && allowed(context, "android.permission.CAMERA") ? ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA : 0);
  }
  private Notification notification(boolean video) {
    NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
    if (Build.VERSION.SDK_INT >= 26) manager.createNotificationChannel(new NotificationChannel("lastcall-active-call", getString(R.string.lastcall_call_active_channel), NotificationManager.IMPORTANCE_LOW));
    Intent launch = getPackageManager().getLaunchIntentForPackage(getPackageName());
    PendingIntent open = PendingIntent.getActivity(this, 86, launch, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    Notification.Builder builder = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, "lastcall-active-call") : new Notification.Builder(this);
    builder.setSmallIcon(getApplicationInfo().icon).setContentTitle(getString(R.string.lastcall_call_active_title)).setOngoing(true).setCategory(Notification.CATEGORY_CALL).setContentIntent(open);
    // Never claim a microphone that is not allowed.
    if (allowed(this, "android.permission.RECORD_AUDIO")) builder.setContentText(video ? getString(R.string.lastcall_call_active_video_text) : getString(R.string.lastcall_call_active_audio_text));
    return builder.build();
  }
  /** The microphone was allowed or the camera switched during the call. */
  static void update(Context context, String id, boolean video) {
    handler.post(() -> {
      LastCallAudioService service = running.get();
      synchronized (LastCallAudioService.class) { if (service == null || id == null || runningId == null || !runningId.replace("-", "").equals(id.replace("-", ""))) return; }
      try {
        if (Build.VERSION.SDK_INT >= 29) service.startForeground(851, service.notification(video), types(context, video));
        else service.startForeground(851, service.notification(video));
      } catch (RuntimeException refused) { LastCallCallTrace.add(context, "media-type-refused"); }
    });
  }
  @Override public int onStartCommand(Intent intent, int flags, int startId) {
    String id = intent == null ? null : intent.getStringExtra("callId");
    boolean video = intent != null && intent.getBooleanExtra("video", false);
    long deadline = intent == null ? 0 : intent.getLongExtra("deadline", 0);
    Promise result;
    synchronized (LastCallAudioService.class) {
      if (id == null || !id.equals(pendingId) || pending == null) { if (pending == null && runningId == null) stopSelf(startId); return START_NOT_STICKY; }
      result = pending; pending = null; pendingId = null;
    }
    try {
      if (deadline != 0 && deadline <= System.currentTimeMillis()) throw new IllegalStateException("Call expired");
      if (Build.VERSION.SDK_INT >= 29) startForeground(851, notification(video), types(this, video));
      else startForeground(851, notification(video));
      running = new WeakReference<>(this);
      synchronized (LastCallAudioService.class) {
        runningId = id; boundId = id; runningActive = deadline == 0;
        if (runningDeadline != null) handler.removeCallbacks(runningDeadline);
        if (deadline != 0) {
          runningDeadline = () -> {
            synchronized (LastCallAudioService.class) {
              if (!id.equals(runningId) || runningActive) return;
              end(getApplicationContext(), id);
            }
            LastCallCallUiService.expirePendingAudio(id);
          };
          handler.postDelayed(runningDeadline, Math.max(0, deadline - System.currentTimeMillis()));
        } else { runningDeadline = null; LastCallHostLease.activate(id); }
      }
      LastCallAudioRoutes.begin(getApplicationContext(), id);
      result.resolve(true);
    } catch (Exception error) { result.reject("CALL_FGS_DENIED", "Android did not allow call microphone service"); stopSelf(); }
    return START_NOT_STICKY;
  }
  @Override public void onDestroy() {
    if (running.get() == this) running.clear();
    if (boundId != null) { LastCallRingback.stop(boundId); LastCallAudioRoutes.end(boundId); LastCallLockScreen.end(boundId); }
    synchronized (LastCallAudioService.class) {
      if (boundId != null && boundId.equals(runningId)) { runningId = null; runningActive = false; if (runningDeadline != null) handler.removeCallbacks(runningDeadline); runningDeadline = null; }
    }
    if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE); else stopForeground(true); super.onDestroy();
  }
  @Override public IBinder onBind(Intent intent) { return null; }
}
