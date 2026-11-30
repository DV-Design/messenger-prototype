package dev.messenger.prototype.transfer;

import android.app.*;
import android.app.job.*;
import android.content.*;
import android.os.Build;

/**
 * Keeps the app's process running while a large file moves phone to phone, so the transfer goes on
 * with the screen off or another app in front (msg-2we). Android 14+: a user-initiated data
 * transfer job (Google's replacement for data-sync services; it can only start while the app is on
 * screen). Older Android: a foreground service with the same progress notification. JavaScript
 * stops it as soon as no bytes move.
 */
final class LastCallTransfer {
  static final int NOTIFICATION_ID = 853;
  static final int JOB_ID = 853;
  static final String CHANNEL_ID = "lastcall-transfers";
  static String title = "LastCall";
  static String text = "";
  static String channelName = "Files";
  static JobParameters job;
  static JobService jobService;
  private LastCallTransfer() {}

  static Notification notification(Context context) {
    NotificationManager manager = context.getSystemService(NotificationManager.class);
    if (Build.VERSION.SDK_INT >= 26 && manager != null && manager.getNotificationChannel(CHANNEL_ID) == null)
      manager.createNotificationChannel(new NotificationChannel(CHANNEL_ID, channelName, NotificationManager.IMPORTANCE_LOW));
    Intent launch = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
    PendingIntent open = launch == null ? null : PendingIntent.getActivity(context, NOTIFICATION_ID, launch, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    Notification.Builder builder = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(context, CHANNEL_ID) : new Notification.Builder(context);
    builder.setSmallIcon(context.getApplicationInfo().icon).setContentTitle(title).setContentText(text).setOngoing(true).setOnlyAlertOnce(true).setCategory(Notification.CATEGORY_PROGRESS);
    if (open != null) builder.setContentIntent(open);
    return builder.build();
  }

  /** true when Android accepted it (an Android 14+ job needs the app on screen). */
  static boolean start(Context context, String newTitle, String newText, String newChannel) {
    title = newTitle; text = newText; channelName = newChannel;
    if (Build.VERSION.SDK_INT >= 34) {
      JobScheduler scheduler = context.getSystemService(JobScheduler.class);
      if (scheduler == null) return false;
      if (scheduler.getPendingJob(JOB_ID) != null) { update(context, newText); return true; }
      JobInfo info = new JobInfo.Builder(JOB_ID, new ComponentName(context, LastCallTransferJob.class))
        .setUserInitiated(true)
        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
        .build();
      try { return scheduler.schedule(info) == JobScheduler.RESULT_SUCCESS; } catch (RuntimeException error) { return false; }
    }
    Intent intent = new Intent(context, LastCallTransferService.class);
    try {
      if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent); else context.startService(intent);
      return true;
    } catch (RuntimeException error) { return false; }
  }

  static void update(Context context, String newText) {
    text = newText;
    if (job == null && !LastCallTransferService.running) return;
    NotificationManager manager = context.getSystemService(NotificationManager.class);
    if (manager != null) manager.notify(NOTIFICATION_ID, notification(context));
  }

  static void stop(Context context) {
    if (Build.VERSION.SDK_INT >= 34) {
      JobService service = jobService; JobParameters params = job;
      job = null; jobService = null;
      if (service != null && params != null) service.jobFinished(params, false);
      JobScheduler scheduler = context.getSystemService(JobScheduler.class);
      if (scheduler != null) scheduler.cancel(JOB_ID);
    }
    context.stopService(new Intent(context, LastCallTransferService.class));
  }
}
