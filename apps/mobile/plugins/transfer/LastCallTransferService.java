package dev.messenger.prototype.transfer;

import android.app.Service;
import android.content.Intent;
import android.os.IBinder;

/** Android 13 and older: a plain foreground service (no type) with the progress notification. */
public final class LastCallTransferService extends Service {
  static volatile boolean running;
  @Override public int onStartCommand(Intent intent, int flags, int startId) {
    running = true;
    startForeground(LastCallTransfer.NOTIFICATION_ID, LastCallTransfer.notification(this));
    return START_NOT_STICKY;
  }
  @Override public void onDestroy() { running = false; super.onDestroy(); }
  @Override public IBinder onBind(Intent intent) { return null; }
}
